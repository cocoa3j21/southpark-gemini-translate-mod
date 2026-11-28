/**
 * 字幕表示同期（再生位置 × cue 時刻）の本体検証。
 */

const assert = require("assert");
const content = require("../content.js");

function koteraCacheKey(text) {
  return content.buildTranslationLookupKey(
    { text, speaker: null, multiSpeaker: false },
    "kotera"
  );
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    content._setState({ userSettings: { style: "kotera", mask_kenny_mumble: false } });
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end };
}

function track(cues, activeCues) {
  return { mode: "hidden", cues, activeCues: activeCues || null };
}

function videoAt(t, tracks) {
  return { currentTime: t, textTracks: tracks, length: tracks.length };
}

console.log("=== South Park AI Translate Mod - Render Sync Test Suite ===\n");

test("1. キャッシュ済み字幕が cue の時刻窓に追従する", () => {
  const c = cue("a", "Line A", 5, 7);
  content.storeTranslationResult(content.cueLineMeta(c), "[訳] A", "kotera");
  const v = videoAt(5.2, [track([c])]);
  const items = content.buildSubtitleDisplayItems(v, null);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].orig, "Line A");
  assert.strictEqual(items[0].trans, "[訳] A");
  assert.strictEqual(items[0].isTranslated, true);
});

test("2. cue 終了後は翻訳があっても表示しない", () => {
  const map = new Map([[koteraCacheKey("Line A"), "[訳] A"]]);
  const v = videoAt(7.0, [track([cue("a", "Line A", 5, 7)])]);
  const items = content.buildSubtitleDisplayItems(v, map);
  assert.deepStrictEqual(items, []);
});

test("3. cue 途中で翻訳が届けばその時点で表示できる", () => {
  const c = cue("b", "Line B", 10, 12);
  content.storeTranslationResult(content.cueLineMeta(c), "訳B", "kotera");
  const v = videoAt(10.5, [track([c])]);
  const items = content.buildSubtitleDisplayItems(v, null);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].trans, "訳B");
});

test("4. 短い cue が連続しても前の字幕は残らない", () => {
  const map = new Map([
    [koteraCacheKey("First"), "訳1"],
    [koteraCacheKey("Second"), "訳2"]
  ]);
  const v = videoAt(3.1, [
    track([
      cue("1", "First", 1, 2),
      cue("2", "Second", 3, 4)
    ])
  ]);
  const items = content.buildSubtitleDisplayItems(v, map);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].orig, "Second");
});

test("5. シーク後は新しい再生位置の cue だけ", () => {
  const map = new Map([
    [koteraCacheKey("Early"), "訳E"],
    [koteraCacheKey("Late"), "訳L"]
  ]);
  const cues = [cue("e", "Early", 1, 2), cue("l", "Late", 50, 52)];
  const v = videoAt(50.5, [track(cues)]);
  const items = content.buildSubtitleDisplayItems(v, map);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].orig, "Late");
});

test("6. activeCues が残っていても currentTime でフィルタする", () => {
  const stale = cue("s", "Stale line", 1, 2);
  const live = cue("l", "Live line", 5, 7);
  const map = new Map([
    [koteraCacheKey("Stale line"), "訳S"],
    [koteraCacheKey("Live line"), "訳L"]
  ]);
  const v = videoAt(5.5, [track([live, stale], [stale, live])]);
  const items = content.buildSubtitleDisplayItems(v, map);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].orig, "Live line");
});

test("7. 未翻訳は原文を出すが時刻外は出さない", () => {
  const map = new Map();
  const v = videoAt(12, [track([cue("x", "Future", 20, 22)])]);
  const items = content.buildSubtitleDisplayItems(v, map);
  assert.deepStrictEqual(items, []);
});

test("8. 先読み urgent は再生位置に近い順", () => {
  const currentTime = 100;
  const lines = [
    { text: "Far", start: 180, end: 182 },
    { text: "OnScreen", start: 99, end: 101 },
    { text: "Near", start: 105, end: 107 }
  ];
  const sorted = content.sortPrefetchLinesByProximity(lines, currentTime);
  assert.strictEqual(sorted[0].text, "OnScreen");
  assert.strictEqual(sorted[1].text, "Near");
  assert.strictEqual(sorted[2].text, "Far");
});

test("9. isCueActiveAtTime は半開区間 [start, end)", () => {
  const c = cue("t", "T", 5, 7);
  assert.strictEqual(content.isCueActiveAtTime(c, 5), true);
  assert.strictEqual(content.isCueActiveAtTime(c, 6.9), true);
  assert.strictEqual(content.isCueActiveAtTime(c, 7), false);
});

test("10. 元 VTT が重なれば 2 件同時に出る（仕様＝欠落ではない）", () => {
  const c1 = cue("g1", "Friends, we gather in this place", 66, 69.5);
  const c2 = cue("g2", "It is then that we must understand", 69.29, 72);
  content.storeTranslationResult(content.cueLineMeta(c1), "[訳] 前", "kotera");
  content.storeTranslationResult(content.cueLineMeta(c2), "[訳] 後", "kotera");
  const v = videoAt(69.4, [track([c1, c2])]);
  const items = content.buildSubtitleDisplayItems(v, null);
  assert.strictEqual(items.length, 2, "重なり 2 件が同時に無い: " + items.length);
  assert.strictEqual(items[0].orig, "Friends, we gather in this place", "開始時刻順でない（前）");
  assert.strictEqual(items[1].orig, "It is then that we must understand", "開始時刻順でない（後）");
  assert.strictEqual(items[0].trans, "[訳] 前");
  assert.strictEqual(items[1].trans, "[訳] 後");
});

test("11. 3 件以上重なった場合は開始時刻の新しい後続 2 件が残る（slice(-2)）", () => {
  const c1 = cue("o1", "One", 10, 20);
  const c2 = cue("o2", "Two", 15, 20);
  const c3 = cue("o3", "Three", 18, 20);
  [c1, c2, c3].forEach((c) => {
    content.storeTranslationResult(content.cueLineMeta(c), "[訳]" + c.id, "kotera");
  });
  const v = videoAt(19, [track([c1, c2, c3])]);
  const items = content.buildSubtitleDisplayItems(v, null);
  assert.strictEqual(items.length, 2, "上限 2 件でない: " + items.length);
  assert.deepStrictEqual(items.map((r) => r.orig), ["Two", "Three"], "後続 2 件が残っていない");
});

test("12. 重複排除は cueId 単位（別 cueId・同一本文は 2 件残る／同一 cueId は 1 件）", () => {
  const a = cue("d1", "Same words", 5, 8);
  const b = cue("d2", "Same words", 6, 8);
  content.storeTranslationResult(content.cueLineMeta(a), "[訳]A", "kotera");
  content.storeTranslationResult(content.cueLineMeta(b), "[訳]B", "kotera");
  const v2 = videoAt(7, [track([a, b])]);
  const two = content.buildSubtitleDisplayItems(v2, null);
  assert.strictEqual(two.length, 2, "別 cueId・同一本文を潰した: " + two.length);

  const t1 = track([cue("same", "Dup line", 5, 8)]);
  const t2 = track([cue("same", "Dup line", 5, 8)]);
  const v1 = videoAt(7, [t1, t2]);
  const one = content.buildSubtitleDisplayItems(v1, null);
  assert.strictEqual(one.length, 1, "同一 cueId が重複した: " + one.length);
});


console.log(`\n=== Test Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
