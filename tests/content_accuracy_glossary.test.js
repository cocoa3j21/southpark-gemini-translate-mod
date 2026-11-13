/**
 * 正確さ（根拠のない呼びかけ禁止）と固有名詞表のプロンプト接続検証。
 * 実訳の改善は保証しない。
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} }
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {}
    }
  }
};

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

console.log("=== South Park AI Translate Mod - Accuracy & Glossary Test Suite ===\n");

test("1. 固有名詞対訳表が kotera の翻訳要求へ入る", () => {
  const kotera = `${bg.KOTERA_SUBTITLE_STYLE}\n${bg.KOTERA_ACCURACY}\n${bg.UNKNOWN_SPEAKER_RULES}\n${bg.PROPER_NOUN_GLOSSARY}`;
  const prompt = bg.buildTranslationPrompt(kotera, ["You are Stan Marsh."], [{ id: "t1", speaker: null }], true, false);
  assert.ok(prompt.includes(bg.PROPER_NOUN_GLOSSARY));
  assert.ok(prompt.includes("Stan Marsh → スタン・マーシュ"));
  assert.ok(prompt.includes("Stan → スタン"));
});

test("2. 固有名詞対訳表が simple の翻訳要求へ入る", () => {
  const simple = `【スタイル：シンプル日本語字幕（通常利用）】\n${bg.SIMPLE_TRANSLATION_DIRECTIVE}\n\n${bg.PROPER_NOUN_GLOSSARY}`;
  const prompt = bg.buildTranslationPrompt(simple, ["Hi, Stan."], [{ id: "t2", speaker: null }], false, true);
  assert.ok(prompt.includes("スタン・マーシュ"));
  assert.ok(prompt.includes("不要にフルネームへ広げない"));
});

test("3. 根拠のない呼びかけを追加しない指示がある（重複禁止語リストではない）", () => {
  assert.ok(bg.KOTERA_ACCURACY.includes("原文にない説明やジョーク、呼びかけ"));
  assert.ok(bg.SIMPLE_TRANSLATION_DIRECTIVE.includes("原文や文脈にない呼びかけ"));
  assert.ok(!bg.KOTERA_ACCURACY.includes("「おい」を禁止"));
  assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("So you're all right?"));
  assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("おい、大丈夫"));
});

test("4. 話者プロファイルと矛盾しない（Stan の口調は維持、表記は別）", () => {
  const stan = bg.resolveSpeechProfile("Stan");
  assert.strictEqual(stan.firstPerson, "オレ");
  assert.ok(bg.PROPER_NOUN_GLOSSARY.includes("話者判定"));
  assert.ok(bg.formatSpeechProfileGuide().includes("Stan:"));
});

test("5. S1E11 診断に So you're all right? が含まれる", () => {
  const path = content.DIAG_TARGET_PATH;
  assert.ok(
    content.matchesDiagTarget("So you're all right?", path, 151)
  );
  const spec = content.DIAG_TARGET_SPECS.find((s) => s.id === "s1e11-miss-ellen-all-right");
  assert.ok(spec);
});

test("6. 診断はキャッシュキー（cacheText）で cue を照合する", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", mask_kenny_mumble: false }
  });
  content.applyDiagStorageFlag({ sp_diag: true });
  global.location = { pathname: content.DIAG_TARGET_PATH };
  const cue = {
    text: "- Hey.\n- Stan.",
    startTime: 35,
    endTime: 37,
    id: "diag-multi"
  };
  const video = {
    currentTime: 35.5,
    textTracks: [{ mode: "hidden", cues: [cue], activeCues: null }],
    length: 1
  };
  const cleaned = content.cleanText(cue.text);
  const map = new Map([[cleaned, "訳"]]);
  const items = content.buildSubtitleDisplayItems(video, map);
  assert.strictEqual(items.length, 1);
  assert.ok(items[0].orig.includes("\n"));
  assert.strictEqual(items[0].cacheText, cleaned);
  assert.notStrictEqual(items[0].orig, items[0].cacheText);
  const ellen = content.cueLineMeta({
    text: "So you're all right?",
    startTime: 151,
    endTime: 153
  });
  assert.ok(content.matchesDiagTarget(ellen.text, content.DIAG_TARGET_PATH, 151));
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
