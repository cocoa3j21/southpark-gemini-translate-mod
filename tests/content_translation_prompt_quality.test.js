/**
 * 翻訳プロンプト品質指示（オフライン）。実モデル品質は未検証。
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");
const names = require("../character_name_glossary.js");
const plan = require("../context_translation_plan.js");
const content = require("../content.js");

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

function koteraSystemSlice() {
  return `${bg.KOTERA_PURPOSE}\n${bg.KOTERA_ACCURACY}\n${bg.KOTERA_CHARACTER_VOICE}\n${bg.UNKNOWN_SPEAKER_RULES}\n${bg.KOTERA_OUTPUT_NOTE}\n${bg.VOCAL_STAGE_TRANSLATION_NOTE}`;
}

console.log("=== Translation Prompt Quality (offline) ===\n");

test("1. UI kotera 表示と内部 style=kotera が対応（実在人物名を出さない）", () => {
  const html = fs.readFileSync(path.join(__dirname, "../popup.html"), "utf8");
  assert.ok(html.includes('value="kotera"'));
  assert.ok(html.includes("原作風"));
  assert.ok(!html.includes("小寺"));
  assert.ok(!html.includes("桑原"));
  assert.ok(!html.includes("凍結"));
});

test("2. kotera に発声説明・Kenny mumbles 方針が入る", () => {
  const sys = koteraSystemSlice();
  const prompt = bg.buildTranslationPrompt(
    sys,
    ["-[Kenny mumbles]\n-That's right."],
    [{ requestId: "r1", id: "x", speaker: null, multiSpeaker: true }],
    false,
    true
  );
  assert.ok(prompt.includes("発声・場面説明"));
  assert.ok(prompt.includes("Kenny mumbles"));
  assert.ok(prompt.includes("話者確定に使わない"));
});

test("3. simple にも発声説明指示が入る（口調表は入らない）", () => {
  const sys = `【simple】\n${bg.SIMPLE_TRANSLATION_DIRECTIVE}\n${bg.VOCAL_STAGE_TRANSLATION_NOTE}`;
  const prompt = bg.buildTranslationPrompt(sys, ["[gasps] Stan?"], [{ requestId: "r2" }], false, true);
  assert.ok(prompt.includes("発声・場面説明"));
  assert.ok(!bg.speechProfileApplies("gemini", "simple"));
});

test("4. 話者不明：my present から一人称を足さない旨（kotera）", () => {
  assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("my present"));
  assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("あたし"));
});

test("5. 文脈 ON 時のみ参照ルールブロックが付く", () => {
  const packet = plan.buildContextPacket(
    { id: "b", text: "Target", start: 12, end: 14 },
    [
      { id: "a", text: "Prior", start: 10, end: 11 },
      { id: "b", text: "Target", start: 12, end: 14 }
    ]
  );
  const onPrompt = bg.buildTranslationPrompt(
    koteraSystemSlice(),
    ["Target"],
    [{ requestId: "ctx-r" }],
    false,
    true,
    [packet]
  );
  const offPrompt = bg.buildTranslationPrompt(
    koteraSystemSlice(),
    ["Target"],
    [{ requestId: "ctx-r" }],
    false,
    true,
    null
  );
  assert.ok(onPrompt.includes(bg.CONTEXT_REFERENCE_TRANSLATION_NOTE.trim().slice(0, 12)));
  assert.ok(!offPrompt.includes("参照行は出力に含めない"));
});

test("6. 固有名詞辞書：dude 固定訳・名前すり替え禁止", () => {
  const block = names.formatCharacterNameGlossaryPrompt();
  assert.ok(block.includes("dude"));
  assert.ok(block.includes("寄せない"));
});

test("7. extreme / literal の styleInstruction に発声ブロックは含めない", () => {
  const bgSrc = fs.readFileSync(path.join(__dirname, "../background.js"), "utf8");
  const sliceStyle = (name) => {
    const re = new RegExp(
      "} else if \\(style === \"" + name + "\"\\) \\{[\\s\\S]*?styleInstruction = `([\\s\\S]*?)`;"
    );
    const m = bgSrc.match(re);
    return m ? m[1] : "";
  };
  assert.ok(bgSrc.includes('if (style === "kotera")'));
  assert.ok(bgSrc.includes("${VOCAL_STAGE_TRANSLATION_NOTE}"));
  assert.ok(sliceStyle("simple").includes("${VOCAL_STAGE_TRANSLATION_NOTE}"));
  assert.ok(!sliceStyle("extreme").includes("VOCAL_STAGE"));
  assert.ok(!sliceStyle("literal").includes("VOCAL_STAGE"));
});

test("8. TRANSLATION_REVISION 11（忠実度・名前・文脈の指示整合）", () => {
  assert.strictEqual(content.TRANSLATION_REVISION, 11);
});

test("9. kotera: 話者不明は口調再現より D 優先・過剰意訳禁止", () => {
  assert.ok(bg.KOTERA_PURPOSE.includes("D の話者不明ルールを優先"));
  assert.ok(bg.KOTERA_ACCURACY.includes("作り変えない"));
});

test("10. simple と文脈 ON で参照ルールが矛盾しない", () => {
  assert.ok(bg.SIMPLE_TRANSLATION_DIRECTIVE.includes("呼びかけの人名"));
  assert.ok(bg.CONTEXT_REFERENCE_TRANSLATION_NOTE.includes("kotera の D と同旨"));
  const packet = plan.buildContextPacket(
    { id: "b", text: "Target", start: 12, end: 14 },
    [{ id: "a", text: "Prior Stan.", start: 10, end: 11 }]
  );
  const sys = `${bg.SIMPLE_TRANSLATION_DIRECTIVE}\n${bg.SLANG_TRANSLATION_NOTE}`;
  const onPrompt = bg.buildTranslationPrompt(sys, ["Target"], [{ requestId: "r" }], false, true, [packet]);
  assert.ok(onPrompt.includes("一人称根拠にしない"));
  assert.ok(onPrompt.includes("呼びかけの人名"));
});

test("11. 名前辞書: すり替え・原文無しの日本語名追加を禁止", () => {
  const block = names.formatCharacterNameGlossaryPrompt();
  assert.ok(block.includes("訳文だけ別人物名に差し替えない"));
  assert.ok(block.includes("原文にその英語表記"));
});

console.log(`\nResult: ${passed} passed`);
