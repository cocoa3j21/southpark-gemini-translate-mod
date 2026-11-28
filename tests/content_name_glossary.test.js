/**
 * 人物名辞書：採用項目のプロンプト接続と話者判定非連動
 */

const assert = require("assert");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const names = require("../character_name_glossary.js");
const bg = require("../background.js");
const content = require("../content.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log("=== South Park AI Translate Mod - Name Glossary Test Suite ===\n");

test("1. 採用済みがプロンプトに入り候補は入らない", () => {
  const adopted = names.getAdoptedEntries().map((r) => r.id);
  const candidates = names.getCandidateEntries().map((r) => r.id);
  assert.ok(adopted.includes("stan_marsh"));
  // Chef は 28名固定語彙で採用済みへ昇格。候補は訳語未確定の mr_slave のみ。
  assert.ok(adopted.includes("chef"));
  assert.deepStrictEqual(candidates, ["mr_slave"]);
  const prompt = bg.PROPER_NOUN_GLOSSARY;
  assert.ok(prompt.includes("Stan Marsh → スタン・マーシュ"));
  assert.ok(prompt.includes("ウェンディ・テスタバーガー"));
  assert.ok(prompt.includes("エレン先生"));
  assert.ok(prompt.includes("シェフ"));
  // Chef の固有名（本名）は話者誤変換防止のためプロンプトへ出さない。
  assert.ok(!prompt.includes("Jerome McElroy"));
  // 候補（Mr. Slave）の訳語は混入しない。
  assert.ok(!prompt.includes("スレイブ"));
});

test("2. 短縮名のフルネーム化を促さない", () => {
  assert.ok(bg.PROPER_NOUN_GLOSSARY.includes("短縮名を不要にフルネームへ広げない"));
  assert.ok(bg.PROPER_NOUN_GLOSSARY.includes("Stan → スタン"));
});

test("3. 話者判定へ流用されない", () => {
  assert.ok(bg.PROPER_NOUN_GLOSSARY.includes("話者判定"));
  assert.strictEqual(content.extractSpeaker("Stan is here", null), null);
  assert.strictEqual(content.extractSpeaker("<v Stan>Hi", null), "Stan");
});

test("4. 既存 Stan 表と矛盾しない", () => {
  const lines = names.formatAdoptedNamePromptLines();
  assert.ok(lines.some((l) => l === "Stan Marsh → スタン・マーシュ"));
  assert.ok(lines.some((l) => l === "Stan → スタン"));
});

test("5. 辞書メタデータに出典URLがある", () => {
  const stan = names.CHARACTER_NAME_ENTRIES.find((r) => r.id === "stan_marsh");
  assert.ok(stan.sourceUrl.includes("southpark.fandom.com/ja/wiki"));
  assert.strictEqual(stan.status, "adopted");
  const wendy = names.CHARACTER_NAME_ENTRIES.find((r) => r.id === "wendy_testaburger");
  assert.ok(wendy.notes.includes("ウエンディ"));
});

test("6. kotera / simple スタイルに接続される", () => {
  const kotera = `${bg.KOTERA_ACCURACY}\n${bg.PROPER_NOUN_GLOSSARY}`;
  const prompt = bg.buildTranslationPrompt(kotera, ["Hi Stan"], [{ id: "1", speaker: null }], false, false);
  assert.ok(prompt.includes("カイル・ブロフロフスキー"));
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
