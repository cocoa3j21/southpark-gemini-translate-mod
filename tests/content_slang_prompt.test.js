/**
 * スラング方針がプロンプトに載ることのみ検証（実モデル品質は保証しない）
 */

const assert = require("assert");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");
const content = require("../content.js");
const names = require("../character_name_glossary.js");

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

console.log("=== South Park AI Translate Mod - Slang Prompt Test Suite ===\n");

test("1. dude 誤音写回避が kotera 要求に入る", () => {
  const block = `${bg.KOTERA_ACCURACY}\n${bg.SLANG_TRANSLATION_NOTE}`;
  const prompt = bg.buildTranslationPrompt(block, ["Dude, what?"], [{ id: "a", speaker: null }], false, false);
  assert.ok(prompt.includes("ダード"));
  assert.ok(prompt.includes("一律固定しない"));
  assert.ok(prompt.includes("呼びかけ・感嘆・普通名詞"));
});

test("2. simple にも同方針が入る", () => {
  const simple = `${bg.SIMPLE_TRANSLATION_DIRECTIVE}\n${bg.SLANG_TRANSLATION_NOTE}`;
  const prompt = bg.buildTranslationPrompt(simple, ["Hey dude."], [{ id: "b", speaker: null }], false, true);
  assert.ok(bg.SLANG_TRANSLATION_NOTE.includes("dude："));
  assert.ok(prompt.includes("スラング"));
});

test("3. 固有名詞辞書に dude の対訳行はない（禁止注記は可）", () => {
  const text = names.formatCharacterNameGlossaryPrompt();
  const adopted = names.formatAdoptedNamePromptLines().join("\n");
  assert.ok(!/dude/i.test(adopted));
  assert.ok(!adopted.includes("ダード"));
  assert.ok(text.includes("dude 等のスラングを固有名詞として扱わない"));
});

test("4. 表示後処理にダード置換はない", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "../content.js"), "utf8");
  assert.ok(!src.includes("ダード"));
  assert.ok(!/replace\([^)]*dude/i.test(src));
});

test("5. 話者判定・ハイフン整形は維持", () => {
  assert.strictEqual(content.extractSpeaker("Dude!", null), null);
  const raw = "Stan, you know it's almost\nValentine's Day.";
  const utter = content.cueUtteranceInfo(raw);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch(raw, utter), false);
});

console.log(`\nResult: ${passed} passed`);
