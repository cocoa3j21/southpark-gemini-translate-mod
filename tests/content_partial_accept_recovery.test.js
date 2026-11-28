/**
 * D4 (K1) / K2 契約版: SAFETY 回復などの部分応答 partialRecovery を受理し、
 * 欠落行は全体拒否せず再送余地を残す。detailReason は contract 版の構造化理由を透過する。
 * 全欠落は contract の missing_id となる（旧 partial_empty 文言ではない）。
 * 欠落 cue のみを 5 秒冷却し、成功 cue は冷却しない。
 * 現行アーキテクチャ(requestId/keyed, MAX_LINES=20)適合。
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/partial" };
global.getComputedStyle = () => ({ position: "relative" });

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

function setup() {
  content._setState({
    userSettings: {
      engine: "gemini",
      gemini_key: "k",
      gemini_model: "gemini-flash-lite-latest",
      gemini_active_model: "gemini-flash-lite-latest",
      style: "kotera",
      context_translation_enabled: false
    }
  });
  const session = content.switchEpisodeSession("/ep/partial", "kotera");
  content._setState({ currentSession: session, isCacheLoaded: true });
  return session;
}

function mk(text, cueId) {
  return { text, cueId, speaker: null, multiSpeaker: false, start: 0, end: 1 };
}

console.log("=== content partial accept recovery (K1) ===\n");

test("1. partialRecovery: 届いた行だけ受理・欠落行は未保存/再送余地", () => {
  const session = setup();
  let items = [mk("A", "a"), mk("B", "b"), mk("C", "c")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = {
    success: true,
    partialRecovery: true,
    usedModel: snap.requestModel,
    translationsKeyed: [
      { requestId: items[0].requestId, text: "訳A" },
      { requestId: items[2].requestId, text: "訳C" }
    ]
  };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  assert.strictEqual(out.accepted, true);
  assert.strictEqual(out.partial, true);
  assert.strictEqual(out.acceptedCount, 2);
  assert.strictEqual(out.missingCount, 1);
  assert.strictEqual(content.resolveStoredTranslation(items[0], "kotera"), "訳A");
  assert.strictEqual(content.resolveStoredTranslation(items[2], "kotera"), "訳C");
  assert.strictEqual(content.resolveStoredTranslation(items[1], "kotera"), null);
  assert.strictEqual(
    content._getState().inFlightTexts.has(content.translationInflightKey(items[1], "kotera")),
    false
  );
  // K2 契約版: 欠落 cue のみを 5 秒冷却し、成功 cue は冷却しない（再送枠を食わせない）。
  assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), true, "欠落cueは冷却中");
  assert.strictEqual(content.isBatchCooldownActive(items[0], "kotera"), false, "成功cue(0)は非冷却");
  assert.strictEqual(content.isBatchCooldownActive(items[2], "kotera"), false, "成功cue(2)は非冷却");
});

test("2. partialRecovery だが全欠落 → 拒否(detailReason=missing_id)", () => {
  // 期待値変更: Detailed 経由となったため、旧 partial_empty ではなく contract の missing_id を返す。
  const session = setup();
  let items = [mk("A", "a")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = { success: true, partialRecovery: true, usedModel: snap.requestModel, translationsKeyed: [] };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "keyed_mismatch");
  assert.strictEqual(out.detailReason, "missing_id");
});

test("3. partialRecovery 無し・欠落 → 従来どおり全体拒否（部分受理しない）", () => {
  const session = setup();
  let items = [mk("A", "a"), mk("B", "b")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = {
    success: true,
    usedModel: snap.requestModel,
    translationsKeyed: [{ requestId: items[0].requestId, text: "訳A" }]
  };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "keyed_mismatch");
  assert.ok(!out.partial);
  assert.strictEqual(content.resolveStoredTranslation(items[0], "kotera"), null);
});

test("4. keyed_mismatch に detailReason が付く", () => {
  const session = setup();
  let items = [mk("A", "a")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = { success: true, usedModel: snap.requestModel, translationsKeyed: [{ requestId: "wrong", text: "x" }] };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "keyed_mismatch");
  assert.ok(typeof out.detailReason === "string" && out.detailReason.length > 0, "detailReason が入る");
});

test("5. SAFETY回収: usedModel が許可リスト内の別 Lite なら成功 cue を救済（失敗 cue のみ冷却）", () => {
  const session = setup();
  let items = [mk("A", "a"), mk("B", "b")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = {
    success: true,
    partialRecovery: true,
    usedModel: "gemini-3.5-flash-lite",
    translationsKeyed: [{ requestId: items[0].requestId, text: "訳A" }]
  };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  // 期待値変更（本次の仕様変更）: 従来は usedModel 不一致だけで model_mismatch 全件拒否→全件冷却。
  // SAFETY 部分回収で応答モデルが許可リスト内の Lite 候補なら成功 cue を保存し、失敗 cue のみ冷却する。
  assert.strictEqual(out.accepted, true);
  assert.strictEqual(out.partial, true);
  assert.strictEqual(out.acceptedCount, 1);
  assert.strictEqual(out.missingCount, 1);
  assert.strictEqual(content.resolveStoredTranslation(items[0], "kotera"), "訳A");
  assert.strictEqual(content.resolveStoredTranslation(items[1], "kotera"), null);
  assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), true, "失敗cueのみ冷却");
  assert.strictEqual(content.isBatchCooldownActive(items[0], "kotera"), false, "成功cueは非冷却");
});

test("7. partialRecovery でも許可リスト外モデルなら model_mismatch を維持", () => {
  const session = setup();
  let items = [mk("A", "a"), mk("B", "b")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = {
    success: true,
    partialRecovery: true,
    usedModel: "gemini-1.0-pro",
    translationsKeyed: [{ requestId: items[0].requestId, text: "訳A" }]
  };
  const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "model_mismatch");
  assert.strictEqual(out.detailReason, "response_model_differs");
  assert.strictEqual(content.resolveStoredTranslation(items[0], "kotera"), null, "拒否時は保存しない");
});

test("6. 欠落 cue の冷却は 5 秒で解ける（時間モックで再送余地を固定）", () => {
  const session = setup();
  let items = [mk("A", "a"), mk("B", "b")];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base;
  try {
    const res = {
      success: true,
      partialRecovery: true,
      usedModel: snap.requestModel,
      translationsKeyed: [{ requestId: items[0].requestId, text: "訳A" }]
    };
    const out = content.acceptBatchTranslationResult(snap, items, session, res, { source: "test" });
    assert.strictEqual(out.accepted, true);
    assert.strictEqual(out.missingCount, 1);
    assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), true, "受理直後は冷却中");
    assert.strictEqual(content.isBatchCooldownActive(items[0], "kotera"), false, "成功cueは非冷却");
    Date.now = () => base + 4900;
    assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), true, "4.9秒ではまだ冷却");
    Date.now = () => base + 5100;
    assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), false, "5.1秒で冷却解除");
    // 冷却解除後はキーが削除され、時刻を戻しても再冷却されない（取りこぼし防止）
    Date.now = () => base;
    assert.strictEqual(content.isBatchCooldownActive(items[1], "kotera"), false, "解除後に再冷却しない");
  } finally {
    Date.now = realNow;
  }
});

console.log(`\n${passed} tests passed.`);
