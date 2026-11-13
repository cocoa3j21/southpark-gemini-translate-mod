/**
 * 通常経路（style=simple）の本体検証。
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const content = require("../content.js");
const bg = require("../background.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log("=== South Park AI Translate Mod - Simple Path Test Suite ===\n");

test("1. simple ではキャラ後処理を行わない", () => {
  assert.strictEqual(
    content.applyCharacterPostprocess("あたしだぜ", "Cartman", { style: "simple" }),
    "あたしだぜ"
  );
  assert.strictEqual(
    content.applyCharacterPostprocess("下品", "Kenny", { style: "simple", maskKenny: true }),
    "下品"
  );
});

test("2. kotera のみキャラ後処理が有効", () => {
  assert.strictEqual(content.characterFeaturesEnabled("simple"), false);
  assert.strictEqual(content.characterFeaturesEnabled("kotera"), true);
  assert.strictEqual(
    content.applyCharacterPostprocess("あたしだぜ", "Cartman", { style: "kotera" }),
    "おいらだぜ"
  );
});

test("3. キャッシュキーはスタイルで区別される", () => {
  const pathEp = "/episodes/test";
  assert.notStrictEqual(
    content.getEpisodeCacheKey(pathEp, "simple"),
    content.getEpisodeCacheKey(pathEp, "kotera")
  );
  assert.ok(content.getEpisodeCacheKey(pathEp, "simple").includes(`_r${content.TRANSLATION_REVISION}_`));
});

test("4. simple は cueId キャッシュ形式を使う", () => {
  const session = content.switchEpisodeSession("/episodes/cue-format", "simple");
  content.storeTranslationResult(
    { text: "Hello", cueId: "cue-a", speaker: null },
  "こんにちは",
    "simple"
  );
  let payload = content.serializeEpisodeCache(session);
  assert.strictEqual(payload.__format, "cue_v2");
  const storageKey = content.buildTranslationLookupKey(
    { text: "Hello", cueId: "cue-a", speaker: null, multiSpeaker: false, start: null, end: null },
    "simple"
  );
  assert.strictEqual(payload.lines[storageKey].trans, "こんにちは");
  payload = content.attachCacheMetadata(payload, session);
  content._resetState();
  const session2 = content.switchEpisodeSession("/episodes/cue-format", "simple");
  const n = content.importEpisodeCachePayload(session2, payload);
  assert.strictEqual(n, 1);
  assert.strictEqual(
    content.resolveStoredTranslation({
      text: "Hello",
      cueId: "cue-a",
      speaker: null,
      multiSpeaker: false
    }, "simple"),
    "こんにちは"
  );
});

test("5. 同一英文の別 cueId を混同しない", () => {
  content.storeTranslationResult(
    { text: "Yeah", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 },
    "うん",
    "simple"
  );
  content.storeTranslationResult(
    { text: "Yeah", cueId: "c2", speaker: null, multiSpeaker: false, start: 3, end: 4 },
    "そうだね",
    "simple"
  );
  const line1 = { text: "Yeah", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  const line2 = { text: "Yeah", cueId: "c2", speaker: null, multiSpeaker: false, start: 3, end: 4 };
  assert.strictEqual(content.resolveStoredTranslation(line1, "simple"), "うん");
  assert.strictEqual(content.resolveStoredTranslation(line2, "simple"), "そうだね");
  assert.strictEqual(
    content.resolveStoredTranslation({ text: "Yeah", cueId: null, speaker: null, multiSpeaker: false }, "simple"),
    null
  );
});

test("6. keyed 不一致は割り当てない", () => {
  const items = [{ text: "a", requestId: "r1" }, { text: "b", requestId: "r2" }];
  assert.strictEqual(
    content.alignBatchTranslations(items, { translationsKeyed: [{ id: "r1", text: "A" }] }),
    null
  );
  assert.deepStrictEqual(
    content.alignBatchTranslations(
      [{ text: "a", requestId: "r1" }],
      { translationsKeyed: [{ id: "r1", text: "A" }] }
    ),
    ["A"]
  );
});

test("7. simple プロンプトにキャラ口調が入らない", () => {
  const bgSrc = fs.readFileSync(path.join(__dirname, "../background.js"), "utf8");
  const start = bgSrc.indexOf('} else if (style === "simple")');
  const end = bgSrc.indexOf('} else if (style === "extreme")');
  const block = bgSrc.slice(start, end);
  assert.ok(bg.SIMPLE_TRANSLATION_DIRECTIVE.includes("自然で簡潔な日本語字幕"));
  assert.ok(block.includes("SIMPLE_TRANSLATION_DIRECTIVE"));
  assert.ok(!block.includes("formatSpeechProfileGuide"));
  assert.strictEqual(bg.speechProfileApplies("gemini", "simple"), false);
  const prompt = bg.buildTranslationPrompt("SYSTEM", ["Line"], [{
    id: "cue-9",
    requestId: "req-9",
    speaker: null
  }], false, true);
  assert.ok(prompt.includes("requestId=req-9"));
  assert.ok(!prompt.includes("firstPerson="));
});

test("8. 重複抑止キーは simple で lineMeta を含む", () => {
  const key = bg.getBatchDedupeKey({
    translationRevision: content.TRANSLATION_REVISION,
    engine: "gemini",
    modelName: "gemini-flash-latest",
    style: "simple",
    texts: ["A", "B"],
    lineMeta: [{ id: "1", requestId: "a1" }, { id: "2", requestId: "a2" }]
  });
  assert.ok(key.includes("simple"));
  assert.ok(key.includes("\u0002"));
  assert.ok(key.startsWith(`r${content.TRANSLATION_REVISION}:`));
});

test("9. kotera キャッシュを simple セッションへ読み込まない", () => {
  const flat = { "Hello": "訳" };
  const n = content.importEpisodeCachePayload({ style: "simple" }, flat);
  assert.strictEqual(n, 0);
  assert.strictEqual(
    content.resolveStoredTranslation({ text: "Hello", cueId: null, speaker: null, multiSpeaker: false }, "simple"),
    null
  );
});

console.log(`\n=== Test Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
