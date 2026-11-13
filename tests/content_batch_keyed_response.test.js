/**
 * requestId 応答契約 + cue 単位キャッシュ（REV 8）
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

const content = require("../content.js");
const contract = require("../batch_response_contract.js");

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

function keyedPayload(items, session, texts) {
  const withIds = content.ensureBatchRequestIds(items, session);
  const rows = withIds.map((item, i) => ({
    id: item.requestId,
    text: texts[i]
  }));
  const snap = content.buildBatchAcceptSnapshot(withIds, session);
  return { success: true, translationsKeyed: rows, usedModel: snap.requestModel };
}

console.log("=== Batch Keyed Response + Cue Cache ===\n");

test("1. 応答が逆順でも正しい cue へ入る", () => {
  const session = content.createEpisodeSession("/ep/rev", "kotera", {
    engine: "gemini",
    gemini_model: "gemini-flash-latest",
    style: "kotera"
  });
  const a = { text: "A", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  const b = { text: "B", cueId: "c2", speaker: null, multiSpeaker: false, start: 3, end: 4 };
  const withIds = content.ensureBatchRequestIds([a, b], session);
  const res = {
    translationsKeyed: [
      { id: withIds[1].requestId, text: "訳B" },
      { id: withIds[0].requestId, text: "訳A" }
    ]
  };
  const aligned = content.alignBatchTranslations(withIds, res);
  assert.deepStrictEqual(aligned, ["訳A", "訳B"]);
});

test("2. 同一英文・別 cueId は kotera でも別保存", () => {
  const a = { text: "Yeah", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  const b = { text: "Yeah", cueId: "c2", speaker: null, multiSpeaker: false, start: 5, end: 6 };
  assert.notStrictEqual(
    content.buildTranslationLookupKey(a, "kotera"),
    content.buildTranslationLookupKey(b, "kotera")
  );
  content.storeTranslationResult(a, "訳1", "kotera");
  content.storeTranslationResult(b, "訳2", "kotera");
  assert.strictEqual(content.resolveStoredTranslation(a, "kotera"), "訳1");
  assert.strictEqual(content.resolveStoredTranslation(b, "kotera"), "訳2");
});

test("3. 欠落 ID は保存しない（index 救済なし）", () => {
  const session = content.switchEpisodeSession("/ep/miss", "simple");
  const item = { text: "Hi", cueId: "z", speaker: null, multiSpeaker: false };
  const withIds = content.ensureBatchRequestIds([item], session);
  const snap = content.buildBatchAcceptSnapshot(withIds, session);
  const res = { success: true, translationsKeyed: [] };
  const out = content.acceptBatchTranslationResult(snap, withIds, session, res, { source: "test" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "keyed_mismatch");
  assert.strictEqual(content.resolveStoredTranslation(item, "simple"), null);
});

test("4. 重複 ID は拒否", () => {
  const ids = ["r1", "r1"];
  const v = contract.validateKeyedTranslations(ids, [
    { id: "r1", text: "a" },
    { id: "r1", text: "b" }
  ]);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.reason, "duplicate_id");
});

test("5. 未知 ID は拒否", () => {
  const items = [{ text: "x", requestId: "only" }];
  const aligned = content.alignBatchTranslations(items, {
    translationsKeyed: [{ id: "other", text: "y" }]
  });
  assert.strictEqual(aligned, null);
});

test("6. 旧 string[] 応答は受理しない", () => {
  const items = [{ text: "a", requestId: "r1" }];
  assert.strictEqual(content.alignBatchTranslations(items, ["訳"]), null);
  assert.strictEqual(content.alignBatchTranslations(items, { translations: ["訳"] }), null);
});

test("7. cueId なしは start/end でスロット分離", () => {
  const a = { text: "Same", cueId: null, speaker: null, multiSpeaker: false, start: 1.0, end: 2.0 };
  const b = { text: "Same", cueId: null, speaker: null, multiSpeaker: false, start: 9.0, end: 10.0 };
  content.storeTranslationResult(a, "訳早", "kotera");
  content.storeTranslationResult(b, "訳遅", "kotera");
  assert.strictEqual(content.resolveStoredTranslation(a, "kotera"), "訳早");
  assert.strictEqual(content.resolveStoredTranslation(b, "kotera"), "訳遅");
});

test("8. 話者条件が違えば再利用しない", () => {
  const text = "Line";
  const a = { text, cueId: "c", speaker: "Kyle", multiSpeaker: false, start: 0, end: 1 };
  const b = { text, cueId: "c", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  content.storeTranslationResult(a, "訳K", "simple");
  assert.strictEqual(content.resolveStoredTranslation(b, "simple"), null);
});

test("9. 同一 cue・時刻・話者で原文が変われば再利用しない", () => {
  const base = {
    text: "Original line",
    cueId: "c-same",
    speaker: "Kyle",
    multiSpeaker: false,
    start: 10,
    end: 12
  };
  content.storeTranslationResult(base, "訳A", "kotera");
  const altered = { ...base, text: "Revised line" };
  assert.strictEqual(content.resolveStoredTranslation(altered, "kotera"), null);
  assert.strictEqual(content.hasStoredTranslation(altered, "kotera"), false);
});

test("10. 遅延受理でも keyed 必須", () => {
  const session = content.switchEpisodeSession("/ep/late-keyed", "kotera");
  const item = { text: "L", cueId: "l1", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const batch = content.ensureBatchRequestIds([item], session);
  const snap = content.buildBatchAcceptSnapshot(batch, session);
  const bad = { success: true, translations: ["だけ"] };
  const out = content.acceptBatchTranslationResult(snap, batch, session, bad, { source: "late" });
  assert.strictEqual(out.accepted, false);
  const good = keyedPayload(batch, session, ["遅延訳"]);
  const out2 = content.acceptBatchTranslationResult(snap, batch, session, good, { source: "late" });
  assert.strictEqual(out2.accepted, true);
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
