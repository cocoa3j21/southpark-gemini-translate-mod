/**
 * kotera 翻訳要求：口調ガイドのバッチ単位スコープ（REV 7）。
 * 実 API は呼ばない。
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {}
    },
    onChanged: { addListener: () => {} }
  }
};

const bg = require("../background.js");
const content = require("../content.js");

const KOTERA_BASE = [
  bg.KOTERA_PURPOSE,
  bg.KOTERA_ACCURACY,
  bg.KOTERA_CHARACTER_VOICE,
  bg.UNKNOWN_SPEAKER_RULES,
  bg.KOTERA_OUTPUT_NOTE,
  bg.PROPER_NOUN_GLOSSARY
].join("\n\n");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(e);
  }
}

function profileRows(prompt) {
  return prompt.split("\n").filter((line) => /^- [A-Za-z]+: 一人称/.test(line));
}

console.log("=== Prompt Profile Scope (batch injection) ===\n");

test("1. 話者不明だけのバッチに人物口調ガイドは入らない", () => {
  const prompt = bg.buildTranslationPrompt(KOTERA_BASE, [
    "We should go on a cruise or something."
  ], [{ id: "n", speaker: null }], true);
  assert.strictEqual(profileRows(prompt).length, 0);
  assert.ok(!prompt.includes("【本バッチで口調プロファイルを適用する話者】"));
  assert.ok(prompt.includes("priority=neutral"));
  assert.ok(prompt.includes(bg.PROPER_NOUN_GLOSSARY));
});

test("2. 複数話者だけのバッチにも人物口調ガイドは入らない", () => {
  const raw = "-My laundry detergent?\n-That's not Kyle's--";
  const meta = content.cueLineMeta({
    id: "45858799953610621852441824",
    text: raw
  });
  assert.strictEqual(meta.multiSpeaker, true);
  const texts = [content.textForTranslation(meta, "kotera")];
  const lineMeta = [content.lineMetaForTranslation(meta)];
  const prompt = bg.buildTranslationPrompt(KOTERA_BASE, texts, lineMeta, true);
  assert.strictEqual(profileRows(prompt).length, 0);
  assert.ok(prompt.includes(bg.MULTI_SPEAKER_LINE_NOTE));
  assert.ok(prompt.includes("priority=neutral"));
  assert.ok(JSON.stringify(texts[0]).includes("laundry detergent"));
});

test("3. 明示話者には承認済みガイドだけが入る", () => {
  const prompt = bg.buildTranslationPrompt(KOTERA_BASE, [
    "[Cartman] Respect my authority."
  ], [{ id: "c", speaker: "Cartman" }], true);
  const rows = profileRows(prompt);
  assert.strictEqual(rows.length, 1);
  assert.ok(rows[0].startsWith("- Cartman:"));
  assert.ok(prompt.includes("【本バッチで口調プロファイルを適用する話者】Cartman"));
  assert.ok(!prompt.includes("- Wendy:"));
  assert.ok(!prompt.includes("- Stan:"));
});

test("4. 混在バッチは対象話者のガイドと行別指定が対応する", () => {
  const prompt = bg.buildTranslationPrompt(KOTERA_BASE, [
    "[Cartman] Respect my authority.",
    "We should go on a cruise or something."
  ], [
    { id: "c", speaker: "Cartman" },
    { id: "n", speaker: null }
  ], true);
  const rows = profileRows(prompt);
  assert.strictEqual(rows.length, 1);
  assert.ok(rows[0].includes("Cartman"));
  assert.ok(prompt.includes("speaker=Cartman"));
  assert.ok(prompt.includes("firstPerson=おいら"));
  assert.ok(prompt.includes("speaker=不明"));
  assert.ok(prompt.includes(bg.NEUTRAL_LINE_NOTE));
});

test("5. 名前対訳辞書は kotera 要求に維持される", () => {
  const prompt = bg.buildTranslationPrompt(KOTERA_BASE, ["Hi Stan."], [{ id: "1", speaker: null }], true);
  assert.ok(prompt.includes(bg.PROPER_NOUN_GLOSSARY));
  assert.strictEqual(profileRows(prompt).length, 0);
});

test("6. 洗剤 cue の表示整形（2行ハイフン）は維持", () => {
  const raw = "-My laundry detergent?\n-That's not Kyle's--";
  const meta = content.cueLineMeta({ id: "x", text: raw });
  const ja = "- 僕の洗濯用洗剤だって？\n- カイルのじゃないわよ——";
  const shown = content.formatUtteranceDisplay(
    content.applyCharacterPostprocess(ja, meta.speaker, { style: "kotera", maskKenny: false }),
    meta.speakerSwitchCue
  );
  assert.ok(shown.startsWith("- "));
  assert.ok(shown.includes("\n- "));
  assert.ok(shown.includes("——"));
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
assert.strictEqual(content.TRANSLATION_REVISION, 11);
process.exit(failed > 0 ? 1 : 0);
