/**
 * D5: stripSubtitleHtmlTags / textForTranslation rawText 優先（オフライン）
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener() {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/tag" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");
content._setState({ userSettings: { engine: "gemini", style: "simple" } });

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

console.log("=== content subtitle tag strip ===\n");

test("1. stripSubtitleHtmlTags: インラインタグを除去", () => {
  assert.strictEqual(content.stripSubtitleHtmlTags("<i>hello</i>"), "hello");
  assert.strictEqual(content.stripSubtitleHtmlTags("a <b>bold</b> c"), "a bold c");
});

test("2. stripSubtitleHtmlTags: <br> は改行として保持", () => {
  assert.strictEqual(content.stripSubtitleHtmlTags("line1<br>line2"), "line1\nline2");
});

test("3. stripSubtitleHtmlTags: v タグを除去", () => {
  assert.strictEqual(content.stripSubtitleHtmlTags("<v Kenny>hello there"), "hello there");
});

test("4. textForTranslation: rawText 優先で HTML 除去", () => {
  const item = { rawText: "<i>Raw italic</i>", text: "stale", speaker: null, multiSpeaker: false };
  assert.strictEqual(content.textForTranslation(item, "simple"), "Raw italic");
});

test("5. textForTranslation: translationText にも除去が冪等", () => {
  const item = { translationText: "Clean text", speaker: null, multiSpeaker: false };
  assert.strictEqual(content.textForTranslation(item, "simple"), "Clean text");
});

test("6. textForTranslation: タグは消え、テキスト内容が残る", () => {
  const item = { rawText: "<b>Kyle</b> hi", speaker: null, multiSpeaker: false };
  const out = content.textForTranslation(item, "simple");
  assert.ok(!out.includes("<b>"), "タグが残らない");
  assert.ok(out.includes("Kyle"), "タグ内の語は本文として残る");
});


// --- F3: 表示側（buildSubtitleDisplayItems）---
function makeVideo(cues, currentTime) {
  return { currentTime: currentTime || 0, textTracks: [{ mode: "hidden", cues, activeCues: null }] };
}
function cueObj(id, text, st, en) {
  return { id, text, startTime: st, endTime: en };
}

test("表示1: orig は raw cue 起点でタグが消える", () => {
  const video = makeVideo([cueObj("s1", "He<i>l</i>lo <b>there</b>", 0, 1)], 0.5);
  const items = content.buildSubtitleDisplayItems(video, new Map());
  assert.ok(items[0].orig.includes("Hello"), "語内タグで分断しない");
  assert.ok(items[0].orig.includes("there"), "語間タグは空白維持");
  assert.ok(!items[0].orig.includes("<") && !items[0].orig.includes(">"), "タグが残らない");
});

test("表示2: 語分断が起きない + cacheText/dedupe は cleanText 版のまま", () => {
  const text = "He<i>l</i>lo world";
  const video = makeVideo([cueObj("s2", text, 0, 1)], 0.5);
  const items = content.buildSubtitleDisplayItems(video, new Map());
  assert.strictEqual(items[0].orig, "Hello world", "orig は raw 起点で結合");
  assert.strictEqual(items[0].cacheText, content.cleanText(text), "cacheText は cleanText 版で不変");
});

test("表示3: 保存済み訳はそのまま解決・表示され、原文側だけタグ除去", () => {
  const meta = content.cueLineMeta(cueObj("s3", "He<i>l</i>lo", 0, 1));
  content.storeTranslationResult(meta, "こんにちは世界", "simple");
  const video = makeVideo([cueObj("s3", "He<i>l</i>lo", 0, 1)], 0.5);
  const items = content.buildSubtitleDisplayItems(video, new Map());
  assert.strictEqual(items[0].trans, "こんにちは世界", "訳はそのまま");
  assert.strictEqual(items[0].orig, "Hello", "原文だけタグ除去");
  assert.strictEqual(items[0].isTranslated, true, "保存済み判定");
});

test("表示4: <br> 改行維持・CRLF・v タグ除去", () => {
  const v1 = makeVideo([cueObj("s4", "A<br>B", 0, 1)], 0.5);
  assert.strictEqual(content.buildSubtitleDisplayItems(v1, new Map())[0].orig, "A\nB");
  const v2 = makeVideo([cueObj("s5", "<v Kenny>hello there", 0, 1)], 0.5);
  assert.strictEqual(content.buildSubtitleDisplayItems(v2, new Map())[0].orig, "hello there");
});

console.log(`\n${passed} tests passed.`);
