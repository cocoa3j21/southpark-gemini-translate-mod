/**
 * cue 対応監査（オフライン）。A/B/C の断定はしない。
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "test" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

global.document = {
  createElement: () => ({ textContent: "", innerHTML: "" }),
  addEventListener: () => {},
  removeEventListener: () => {},
  fullscreenElement: null,
  body: { appendChild: () => {} }
};

const content = require("../content.js");

let passed = 0;

function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end, voice: null };
}

function track(cues) {
  return { mode: "hidden", cues, activeCues: null };
}

function keyedRes(items, session, texts) {
  const withIds = content.ensureBatchRequestIds(items, session);
  return {
    success: true,
    translationsKeyed: withIds.map((item, i) => ({ id: item.requestId, text: texts[i] }))
  };
}

console.log("=== Cue Alignment Audit ===\n");

test("1. keyed 不一致は保存しない（ずらし割当なし）", () => {
  const items = [{ text: "a", requestId: "r1" }, { text: "b", requestId: "r2" }];
  assert.strictEqual(
    content.alignBatchTranslations(items, { translationsKeyed: [{ id: "r1", text: "A" }] }),
    null
  );
});

test("2. requestId 照合で配列を返す", () => {
  const session = content.createEpisodeSession("/t", "simple", { style: "simple" });
  const items = [{ text: "Hi", cueId: "1", speaker: null, multiSpeaker: false }];
  const withIds = content.ensureBatchRequestIds(items, session);
  const res = keyedRes(withIds, session, ["やあ"]);
  assert.deepStrictEqual(content.alignBatchTranslations(withIds, res), ["やあ"]);
});

test("3. kotera：同一 cleanText・異なる cueId は別キー", () => {
  const a = { text: "Yeah", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  const b = { text: "Yeah", cueId: "c2", speaker: null, multiSpeaker: false, start: 3, end: 4 };
  const ka = content.buildTranslationLookupKey(a, "kotera");
  const kb = content.buildTranslationLookupKey(b, "kotera");
  assert.notStrictEqual(ka, kb);
  content.storeTranslationResult(a, "訳1", "kotera");
  content.storeTranslationResult(b, "訳2", "kotera");
  assert.strictEqual(content.resolveStoredTranslation(a, "kotera"), "訳1");
  assert.strictEqual(content.resolveStoredTranslation(b, "kotera"), "訳2");
});

test("4. simple：同一原文・異なる cueId は別エントリ", () => {
  const a = { text: "Yeah", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  const b = { text: "Yeah", cueId: "c2", speaker: null, multiSpeaker: false, start: 3, end: 4 };
  content.storeTranslationResult(a, "訳1", "simple");
  content.storeTranslationResult(b, "訳2", "simple");
  assert.strictEqual(content.resolveStoredTranslation(a, "simple"), "訳1");
  assert.strictEqual(content.resolveStoredTranslation(b, "simple"), "訳2");
});

test("5. 表示：同一原文・異なる cueId が同時 active なら両方出す", () => {
  content._setState({
    userSettings: { style: "simple", display_mode: "japanese_only", mask_kenny_mumble: false },
    isCacheLoaded: true
  });
  const session = content.switchEpisodeSession("/ep/dup-text", "simple");
  const a = { text: "Same", cueId: "id-a", speaker: null, multiSpeaker: false, start: 0, end: 2 };
  const b = { text: "Same", cueId: "id-b", speaker: null, multiSpeaker: false, start: 0, end: 2 };
  content.storeTranslationResult(a, "訳A", "simple");
  content.storeTranslationResult(b, "訳B", "simple");
  const video = {
    currentTime: 1,
    textTracks: [track([
      cue("id-a", "Same", 0, 2),
      cue("id-b", "Same", 0, 2)
    ])],
    length: 1
  };
  const items = content.buildSubtitleDisplayItems(video, content._getState().translatedMap);
  assert.strictEqual(items.length, 2);
  const trans = items.map((i) => i.trans).sort();
  assert.deepStrictEqual(trans, ["訳A", "訳B"]);
  void session;
});

test("6. 遅延受理：文脈不一致は保存しない", () => {
  const session = content.switchEpisodeSession("/ep/late", "kotera");
  const item = { text: "Line", cueId: "z", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const batch = content.ensureBatchRequestIds([item], session);
  const snap = content.buildBatchAcceptSnapshot(batch, session);
  content.rebindEpisodeCacheContext();
  const res = keyedRes(batch, session, ["訳"]);
  const out = content.acceptBatchTranslationResult(snap, batch, session, res, { source: "late" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "context_mismatch");
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
