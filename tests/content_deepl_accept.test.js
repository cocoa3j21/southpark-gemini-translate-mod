/**
 * DeepL 応答受理（モデル照合・エンジン切替）オフライン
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

function makeItems(session) {
  let items = [{ text: "Hello", cueId: "c1", speaker: null, multiSpeaker: false }];
  return content.ensureBatchRequestIds(items, session);
}

console.log("=== DeepL Accept / Model Guard ===\n");

test("1. DeepL RPC は gemini_active_model ではなく deepl トークン", () => {
  content._setState({
    userSettings: {
      engine: "deepl",
      deepl_type: "free",
      deepl_auth: "k",
      gemini_active_model: "gemini-flash-latest"
    }
  });
  const session = content.createEpisodeSession("/ep/deepl", "simple");
  const msg = content.buildTranslateBatchMessage(makeItems(session), session);
  assert.strictEqual(msg.engine, "deepl");
  assert.strictEqual(msg.modelName, "deepl-free");
  assert.strictEqual(session.model, "deepl-free");
});

test("2. Gemini active 残存でも DeepL 一致応答は受理", () => {
  content._setState({
    userSettings: {
      engine: "deepl",
      deepl_type: "pro",
      deepl_auth: "k",
      gemini_active_model: "gemini-2.0-flash-lite"
    },
    currentSession: null
  });
  const session = content.createEpisodeSession("/ep/ok", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ id: items[0].requestId, text: "やあ" }],
    usedModel: "deepl-pro",
    requestedModel: "deepl-pro"
  });
  assert.strictEqual(res.accepted, true);
  assert.ok(content.hasStoredTranslation(items[0], "simple"));
});

test("3. Gemini モデル不一致は引き続き拒否", () => {
  content._setState({
    userSettings: {
      engine: "gemini",
      style: "simple",
      gemini_active_model: "gemini-flash-latest"
    }
  });
  const session = content.createEpisodeSession("/ep/g", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ id: items[0].requestId, text: "やあ" }],
    usedModel: "gemini-2.0-flash-lite"
  });
  assert.strictEqual(res.accepted, false);
  assert.strictEqual(res.reason, "model_mismatch");
  assert.ok(!content.hasStoredTranslation(items[0], "simple"));
});

test("4. エンジン変更後の古いスナップショットは context_mismatch", () => {
  content._setState({
    userSettings: { engine: "gemini", style: "simple", gemini_active_model: "gemini-flash-latest" }
  });
  const session = content.createEpisodeSession("/ep/sw", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  content._setState({
    userSettings: { engine: "deepl", deepl_type: "free", deepl_auth: "k" },
    currentSession: content.createEpisodeSession("/ep/sw", "simple")
  });
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ id: items[0].requestId, text: "やあ" }],
    usedModel: "deepl-free"
  });
  assert.strictEqual(res.accepted, false);
  assert.strictEqual(res.reason, "context_mismatch");
});

test("5. requestId 不一致は keyed_mismatch で保存しない", () => {
  content._setState({
    userSettings: { engine: "deepl", deepl_type: "free", deepl_auth: "k" }
  });
  const session = content.createEpisodeSession("/ep/key", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ id: "wrong-id", text: "やあ" }],
    usedModel: "deepl-free"
  });
  assert.strictEqual(res.accepted, false);
  assert.strictEqual(res.reason, "keyed_mismatch");
  assert.ok(!content.hasStoredTranslation(items[0], "simple"));
});

test("6. DeepL プラン token 不一致は model_mismatch", () => {
  content._setState({
    userSettings: { engine: "deepl", deepl_type: "free", deepl_auth: "k" }
  });
  const session = content.createEpisodeSession("/ep/plan", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snapshot, items, session, {
    success: true,
    translationsKeyed: [{ id: items[0].requestId, text: "やあ" }],
    usedModel: "deepl-pro"
  });
  assert.strictEqual(res.accepted, false);
  assert.strictEqual(res.reason, "model_mismatch");
});

(async () => {
  content._resetState();
  content._setState({
    userSettings: {
      engine: "deepl",
      deepl_type: "free",
      deepl_auth: "pipeline-key",
      gemini_active_model: "gemini-flash-latest",
      style: "simple"
    }
  });
  const session = content.createEpisodeSession("/ep/pipeline", "simple");
  content._setState({ currentSession: session });
  const items = makeItems(session);
  const msg = content.buildTranslateBatchMessage(items, session);
  const snapshot = content.buildBatchAcceptSnapshot(items, session);

  global.fetch = async (url, opts) => {
    if (!String(url).includes("/v2/translate")) throw new Error(`unexpected ${url}`);
    const parsed = JSON.parse(String(opts.body || "{}"));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        translations: parsed.text.map((t) => ({ text: `訳:${t}` }))
      })
    };
  };

  const batch = await bg.handleTranslateBatch({
    type: "TRANSLATE_BATCH",
    engine: msg.engine,
    apiKey: msg.apiKey,
    apiType: msg.apiType,
    texts: msg.texts,
    lineMeta: msg.lineMeta,
    style: msg.style,
    targetLang: msg.targetLang,
    modelName: msg.modelName,
    translationRevision: msg.translationRevision
  });

  const rpc = { success: true, ...batch };
  const accept = content.acceptBatchTranslationResult(snapshot, items, session, rpc, { source: "rpc" });
  assert.strictEqual(accept.accepted, true);
  assert.strictEqual(batch.usedModel, "deepl-free");
  assert.strictEqual(batch.requestedModel, "deepl-free");
  assert.ok(content.hasStoredTranslation(items[0], "simple"));
  assert.ok(!content.responseModelMatchesSnapshot(
    snapshot,
    { success: true, usedModel: "gemini-flash-latest", translationsKeyed: [] }
  ));
  console.log("  [PASS] 7. 要求→background→受付→保存（DeepL 単独パイプライン）");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
