/**
 * Gemini 自動モデル選択の整合性（オフライン）
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const spSel = require("../gemini_model_selector.js");
const spCache = require("../translation_revision.js");
require("../gemini_standard_model.js");
const bg = require("../background.js");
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

console.log("=== Gemini Auto Model ===\n");

const DEFAULT = spSel.DEFAULT_CANDIDATE_ID;

test("1. 未同期時は既定候補を snapshot に使う", () => {
  assert.strictEqual(content.getGeminiModelForRequest(), DEFAULT);
});

test("2. 実使用モデルでキャッシュキーが分離", () => {
  const path = "/ep/auto";
  const a = content.getEpisodeCacheKey(path, "kotera", {
    engine: "gemini",
    style: "kotera",
    gemini_active_model: "gemini-flash-latest"
  });
  const b = content.getEpisodeCacheKey(path, "kotera", {
    engine: "gemini",
    style: "kotera",
    gemini_active_model: "gemini-3.5-flash-lite"
  });
  assert.notStrictEqual(a, b);
});

test("3. storage 由来の active が RPC modelName に入る", () => {
  content._setState({
    userSettings: {
      engine: "gemini",
      style: "simple",
      gemini_active_model: "gemini-3.5-flash-lite"
    }
  });
  const session = content.createEpisodeSession("/ep/msg", "simple");
  const msg = content.buildTranslateBatchMessage(
    [{ text: "Hi", cueId: "c1", speaker: null, multiSpeaker: false }],
    session
  );
  assert.strictEqual(msg.modelName, "gemini-3.5-flash-lite");
  assert.strictEqual(session.model, "gemini-3.5-flash-lite");
});

test("4. dedupe は message の modelName を尊重", () => {
  const base = {
    engine: "gemini",
    style: "kotera",
    texts: ["A"],
    translationRevision: spCache.TRANSLATION_REVISION,
    lineMeta: []
  };
  const k1 = bg.getBatchDedupeKey({ ...base, modelName: "gemini-3.5-flash-lite" });
  const k2 = bg.getBatchDedupeKey({ ...base, modelName: DEFAULT });
  assert.notStrictEqual(k1, k2);
});

test("5. モデル不一致応答は受理しない", () => {
  const session = content.createEpisodeSession("/ep/mismatch", "simple");
  content._setState({ currentSession: session, userSettings: { engine: "gemini", style: "simple", gemini_active_model: DEFAULT } });
  let items = [{ text: "Hi", cueId: "c1", speaker: null, multiSpeaker: false }];
  items = content.ensureBatchRequestIds(items, session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ requestId: items[0].requestId, text: "やあ" }],
    usedModel: "gemini-2.0-flash-lite"
  });
  assert.strictEqual(res.accepted, false);
  assert.strictEqual(res.reason, "model_mismatch");
});

test("6. popup にモデル選択 UI がない", () => {
  const fs = require("fs");
  const html = fs.readFileSync(require("path").join(__dirname, "../popup.html"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(!html.includes('id="gemini_model"'));
  assert.ok(html.includes("自動選択"));
});

console.log(`\nResult: ${passed} passed`);
