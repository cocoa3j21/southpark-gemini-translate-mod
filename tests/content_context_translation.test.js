/**
 * 文脈翻訳：本番経路のオフライン検証（REV 9）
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
const bg = require("../background.js");
const plan = require("../context_translation_plan.js");
const contract = require("../batch_response_contract.js");
const spCache = require("../translation_revision.js");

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

function mockVideo(cues) {
  const cueList = cues.map((c) => ({
    id: c.id,
    text: c.text,
    startTime: c.start,
    endTime: c.end,
    voice: c.voice || null
  }));
  cueList.length = cues.length;
  return { textTracks: [{ cues: cueList }] };
}

const sampleCues = [
  { id: "a", start: 10, end: 12, text: "Prior line" },
  { id: "b", start: 12, end: 14, text: "Target line" },
  { id: "c", start: 14, end: 16, text: "Next line" }
];

console.log("=== Context Translation (production wiring, offline) ===\n");

test("1. オフ時は文脈パケットなし・従来 RPC", () => {
  content._setState({ userSettings: { context_translation_enabled: false } });
  const item = { text: "Target line", cueId: "b", start: 12, end: 14, speaker: null, multiSpeaker: false };
  const [row] = content.attachContextToBatchItems([item]);
  assert.strictEqual(row.contextPacket, null);
  assert.strictEqual(row.contextFingerprint, "");
  const session = content.createEpisodeSession("/ep/ctx", "simple");
  const msg = content.buildTranslateBatchMessage([row], session);
  assert.strictEqual(msg.contextTranslationEnabled, false);
  assert.ok(!msg.texts.some((t) => t.includes("Prior line")));
  assert.strictEqual(bg.formatContextReferenceBlock(msg.contextPackets, msg.lineMeta), "");
});

test("2. オン時は文脈と対象が分離される", () => {
  content._setState({
    userSettings: { context_translation_enabled: true },
    currentVideo: mockVideo(sampleCues)
  });
  const item = { text: "Target line", cueId: "b", start: 12, end: 14, speaker: null, multiSpeaker: false };
  const [row] = content.attachContextToBatchItems([item]);
  assert.ok(row.contextPacket);
  assert.strictEqual(row.contextPacket.target.cueId, "b");
  assert.ok(row.contextPacket.context.some((r) => r.cueId === "a"));
  assert.ok(row.contextFingerprint);
  const session = content.createEpisodeSession("/ep/ctx-on", "kotera", { context_translation_enabled: true });
  const withIds = content.ensureBatchRequestIds([row], session);
  const msg = content.buildTranslateBatchMessage(withIds, session);
  assert.strictEqual(msg.contextTranslationEnabled, true);
  assert.strictEqual(msg.texts.length, 1);
  assert.strictEqual(msg.texts[0], "Target line");
  const block = bg.formatContextReferenceBlock(msg.contextPackets, msg.lineMeta);
  assert.ok(block.includes("参照文脈"));
  assert.ok(block.includes("Prior line"));
});

test("3. 端 cue・文脈不足でも要求を組み立てられる", () => {
  const edge = [{ id: "only", start: 0, end: 1, text: "Solo" }];
  content._setState({
    userSettings: { context_translation_enabled: true },
    currentVideo: mockVideo(edge)
  });
  const item = { text: "Solo", cueId: "only", start: 0, end: 1, speaker: null, multiSpeaker: false };
  const [row] = content.attachContextToBatchItems([item]);
  assert.ok(row.contextPacket);
  assert.strictEqual(row.contextPacket.context.length, 0);
});

test("4. dedupe / accept キーはオン・オフと fingerprint で分かれる", () => {
  const session = content.createEpisodeSession("/ep/dedupe", "simple");
  const base = { text: "Yeah", cueId: "x", speaker: null, multiSpeaker: false, start: 1, end: 2 };
  content._setState({ userSettings: { context_translation_enabled: false } });
  const offMsg = content.buildTranslateBatchMessage(
    content.ensureBatchRequestIds(content.attachContextToBatchItems([base]), session),
    session
  );
  const kOff = content.buildBatchAcceptKey(offMsg);
  content._setState({
    userSettings: { context_translation_enabled: true },
    currentVideo: mockVideo([{ id: "p", start: 0, end: 1, text: "ctx" }, { id: "x", start: 1, end: 2, text: "Yeah" }])
  });
  const onMsg = content.buildTranslateBatchMessage(
    content.ensureBatchRequestIds(content.attachContextToBatchItems([base]), session),
    session
  );
  const kOn = content.buildBatchAcceptKey(onMsg);
  assert.notStrictEqual(kOff, kOn);
  assert.ok(kOff.includes(":ctx:off"));
  assert.ok(kOn.includes(":ctx:") && !kOn.endsWith(":ctx:off"));
  assert.strictEqual(bg.getBatchDedupeKey(onMsg), content.buildBatchAcceptKey(onMsg));
});

test("5. ルックアップキーとキャッシュエントリは fingerprint 不一致を拒否", () => {
  const item = { text: "Hi", cueId: "c1", speaker: null, multiSpeaker: false, contextFingerprint: "fp-a" };
  const keyA = content.buildTranslationLookupKey(item, "kotera");
  const keyB = content.buildTranslationLookupKey({ ...item, contextFingerprint: "fp-b" }, "kotera");
  assert.notStrictEqual(keyA, keyB);
  content.storeTranslationResult(item, "訳A", "kotera");
  assert.strictEqual(content.resolveStoredTranslation(item, "kotera"), "訳A");
  assert.strictEqual(content.resolveStoredTranslation({ ...item, contextFingerprint: "fp-b" }, "kotera"), null);
  assert.ok(
    contract.translationCacheEntryMatches(
      { trans: "訳A", contextFingerprint: "fp-a" },
      { ...item, contextFingerprint: "fp-b" }
    ) === false
  );
});

test("6. エピソードキャッシュキーは ctx0 / ctx1 を分離", () => {
  const path = "/episodes/ctx-bucket";
  const base = { engine: "gemini", gemini_model: "gemini-flash-latest", style: "simple" };
  const off = content.getEpisodeCacheKey(path, "simple", { ...base, context_translation_enabled: false });
  const on = content.getEpisodeCacheKey(path, "simple", { ...base, context_translation_enabled: true });
  assert.notStrictEqual(off, on);
  assert.ok(off.endsWith("_ctx0"));
  assert.ok(on.endsWith("_ctx1"));
  assert.strictEqual(spCache.contextTranslationTokenForCache({ context_translation_enabled: false }), "ctx0");
  assert.strictEqual(spCache.contextTranslationTokenForCache({ context_translation_enabled: true }), "ctx1");
});

test("7. 設定変更後の遅延応答は文脈フラグ不一致で弾く", () => {
  const session = content.createEpisodeSession("/ep/late", "simple", { context_translation_enabled: true });
  content._setState({ userSettings: { context_translation_enabled: true } });
  const item = { text: "L", cueId: "l1", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const snap = content.buildBatchAcceptSnapshot(content.ensureBatchRequestIds([item], session), session);
  assert.strictEqual(snap.contextTranslationEnabled, true);
  content._setState({ userSettings: { context_translation_enabled: false } });
  assert.strictEqual(content.snapshotMatchesAcceptContext(snap), false);
});

test("8. requestId 契約（重複・未知・欠落）は既存どおり拒否", () => {
  const parse = bg.parseGeminiKeyedTranslationResponse;
  const good = JSON.stringify([{ requestId: "r1", text: "a" }]);
  assert.strictEqual(parse(good, ["r1"]).ok, true);
  const dup = JSON.stringify([{ requestId: "r1", text: "a" }, { requestId: "r1", text: "b" }]);
  assert.strictEqual(parse(dup, ["r1", "r2"]).ok, false);
  const unknown = JSON.stringify([{ requestId: "rx", text: "a" }]);
  assert.strictEqual(parse(unknown, ["r1"]).ok, false);
  const missing = JSON.stringify([{ requestId: "r1", text: "a" }]);
  assert.strictEqual(parse(missing, ["r1", "r2"]).ok, false);
});

test("9. プロンプトは対象件数のみ・文脈ブロックは参照専用", () => {
  const packet = plan.buildContextPacket(sampleCues[1], sampleCues);
  const meta = [{ requestId: "rid-1", id: "b" }];
  const prompt = bg.buildTranslationPrompt("SYS", ["Target line"], meta, false, true, [packet]);
  assert.ok(prompt.includes("参照文脈"));
  assert.ok(prompt.includes("Target line"));
  assert.ok(prompt.includes("requestId"));
  assert.ok(!prompt.includes('"translationsByCueId"'));
});

test("10. 名前辞書・発声表示・空枠系の既存 export は維持", () => {
  assert.strictEqual(typeof content.applyCharacterPostprocess, "function");
  assert.strictEqual(typeof content.applyDisplayVocalStageLocalization, "function");
  assert.strictEqual(typeof content.isLineSubtitleDecorativeOnly, "function");
  assert.strictEqual(content.TRANSLATION_REVISION, 11);
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
