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

test("12. 2026-11-29 追加分（テレンス／フィリップ／サタン）と、見送り分の不採用を検証", () => {
  assert.ok(lines.includes("Terrance → テレンス"), "Terrance 未収録");
  assert.ok(lines.includes("Phillip → フィリップ"), "Phillip 未収録");
  assert.ok(lines.includes("Satan → サタン"), "Satan 未収録");
  assert.ok(lines.includes("Terrance and Phillip → テレンス&フィリップ"), "コンビ名 未収録");
  // Wikipedia JA 実測では「テレンス」。誤記の「テランス」を行として立てない
  assert.ok(!lines.some((l) => l.includes("テランス")), "誤記テランスが混入");
  // Heidi は出典（Wikipedia JA 一覧・Fandom ja）で表記を確認できなかったため未採用
  assert.ok(!lines.some((l) => l.includes("Heidi")), "未確認の Heidi を採用した");
  // 実在人物（サッダーム・フセイン）は固定しない契約を維持（#9 の拡張）
  assert.ok(!block.includes("サッダーム"), "実在人物が混入");
  // 候補は mr_slave のまま（adopted 増で candidate を増やさない）
  assert.deepStrictEqual(names.getCandidateEntries().map((r) => r.id), ["mr_slave"]);
});

test("13. 2026-11-30 追加分（メフィスト博士）と、見送り 3 名の不採用を検証", () => {
  assert.ok(lines.includes("Dr. Mephisto → メフィスト博士"), "Dr. Mephisto 未収録");
  assert.ok(lines.includes("Dr. Alphonse Mephisto → メフィスト博士"), "フルネーム未収録");
  assert.ok(lines.includes("Mephisto → メフィスト"), "Mephisto 単独が未収録");
  // 息子は Terrance Mephesto（綴りが違う）→ Mephisto のキーに吸収されない
  assert.ok(!lines.some((l) => l.startsWith("Mephesto")), "息子 Mephesto を誤ってキー化");
  // 見送り: Scuzzlebutt / Gregory は Wikipedia JA raw に 0 行、Mecha-Streisand は実在人物由来
  for (const absent of ["Scuzzlebutt", "スカズル", "Gregory", "グレゴリー"]) {
    assert.ok(!block.includes(absent), "見送り対象が混入: " + absent);
  }
  assert.ok(!block.includes("ストライサンド"), "実在人物が混入");
  assert.ok(names.getAdoptedEntries().some((e) => e.id === "dr_mephisto"), "dr_mephisto 未採用");
  // 候補は mr_slave のみ（今回の追加で candidate を増やさない）
  assert.deepStrictEqual(names.getCandidateEntries().map((e) => e.id), ["mr_slave"]);
  assert.ok(names.getAdoptedEntries().length >= 33, "adopted " + names.getAdoptedEntries().length);
});
console.log(`\n${passed} tests passed.`);
