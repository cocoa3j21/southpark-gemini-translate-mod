/**
 * SW の同一 RPC 内フォールバック（要求 Lite A → 実行 Lite B）応答の受理を検証する。
 *
 * 実測 2026-11-28: `content.js:3751 (executeBatchWithRetry)` で
 *   [SouthPark-AI] Translation failed permanently (attempt 1/3): Error: 結果受付不可: model_mismatch
 * → responseModelMatchesSnapshot の完全一致だけが通り、正当なフォールバック訳を全件破棄していた
 *   （snapshotMatchesAcceptContext は同じ切替を許容しており非対称だった）。
 */
const assert = require("assert");

const store = {};
global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "test" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: async () => ({ success: true, translationsKeyed: [] }),
    lastError: null
  },
  storage: {
    local: {
      get: async (key) => (key === null ? { ...store } : { [key]: store[key] }),
      set: async (obj) => Object.assign(store, obj)
    },
    onChanged: { addListener: () => {} }
  }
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
global.location = { pathname: "/ep/model-fallback" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");
const sel = require("../gemini_model_selector.js");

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

const LITE_A = "gemini-flash-lite-latest";

function otherLite(except) {
  const lite = sel.candidateIdsInOrder().filter(
    (id) => sel.isLiteCandidateId(id) && id !== except
  );
  assert.ok(lite.length > 0, "比較用の別 Lite 候補が無い");
  return lite[0];
}

function setup(engine) {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: engine || "gemini",
    style: "kotera",
    gemini_key: "fake",
    deepl_auth: "fake:fx",
    deepl_type: "free",
    context_translation_enabled: false,
    mask_kenny_mumble: false
  });
  return content.switchEpisodeSession("/ep/model-fallback", "kotera");
}

function batch(session) {
  return content.ensureBatchRequestIds(
    [{ text: "Hi there", cueId: "c1", speaker: null, multiSpeaker: false, start: 1, end: 2 }],
    session
  );
}

function keyedResponse(items, usedModel, requestedModel) {
  return {
    success: true,
    usedModel,
    requestedModel,
    translationsKeyed: items.map((it, i) => ({ id: it.requestId, text: "訳" + i }))
  };
}

console.log("=== SW model fallback accept ===\n");

test("0. 前提: snapshot.requestModel は Lite 候補である", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  assert.ok(snap.requestModel, "requestModel が無い");
  assert.strictEqual(sel.isLiteCandidateId(snap.requestModel), true, snap.requestModel);
});

test("1. 要求 Lite A → 実行 Lite B のフォールバックは受理する", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const b = otherLite(snap.requestModel);
  const out = content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, b, snap.requestModel), { source: "test" }
  );
  assert.strictEqual(out.accepted, true, JSON.stringify(out));
  assert.strictEqual(content._getState().modelFallbackAcceptCount, 1, "受理実績が記録されていない");
});

test("2. 完全一致（従来経路）は fallback カウントを増やさない", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const out = content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, snap.requestModel, snap.requestModel), { source: "test" }
  );
  assert.strictEqual(out.accepted, true, JSON.stringify(out));
  assert.strictEqual(content._getState().modelFallbackAcceptCount, 0);
});

test("3. 実行モデルが非 Lite（gemini-3.1-flash）なら従来どおり model_mismatch", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const out = content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, "gemini-3.1-flash", snap.requestModel), { source: "test" }
  );
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "model_mismatch", JSON.stringify(out));
});

test("4. 実行モデルが別モダリティ（-tts / -image）なら拒否", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  for (const bad of ["gemini-3.8-flash-lite-tts", "gemini-2.0-flash-exp-image-generation"]) {
    const out = content.acceptBatchTranslationResult(
      snap, it, session, keyedResponse(it, bad, snap.requestModel), { source: "test" }
    );
    assert.strictEqual(out.accepted, false, bad + " を受理した");
    assert.strictEqual(out.reason, "model_mismatch", bad + ": " + JSON.stringify(out));
  }
});

test("5. BG が報告した requestedModel が要求と違う場合は混入疑いで拒否", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const lits = sel.candidateIdsInOrder().filter((id) => sel.isLiteCandidateId(id));
  const a = snap.requestModel;
  const b = lits.find((id) => id !== a);
  const c = lits.find((id) => id !== a && id !== b);
  assert.ok(b && c, "検証には 3 つの Lite 候補が必要");
  const out = content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, b, c), { source: "test" }
  );
  assert.strictEqual(out.accepted, false);
  assert.strictEqual(out.reason, "model_mismatch", JSON.stringify(out));
  assert.strictEqual(content._getState().modelFallbackAcceptCount, 0);
});

test("6. deepl エンジンでは Lite フォールバック救済を使わない", () => {
  const session = setup("deepl");
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  assert.strictEqual(snap.engine, "deepl", "前提: deepl セッションでない");
  const out = content.acceptBatchTranslationResult(
    snap, it, session,
    { success: true, usedModel: "gemini-3.5-flash-lite", requestedModel: snap.requestModel,
      translationsKeyed: it.map((x, i) => ({ id: x.requestId, text: "訳" + i })) },
    { source: "test" }
  );
  assert.strictEqual(
    content.isLegitSwModelFallback(
      { engine: "deepl", requestModel: snap.requestModel },
      { usedModel: "gemini-3.5-flash-lite" }
    ),
    false, "deepl で救済が効いている"
  );
  assert.strictEqual(out.accepted, false, JSON.stringify(out));
});

test("7. isLegitSwModelFallback の境界（宣言必須・同一は false）", () => {
  const snap = { engine: "gemini", requestModel: LITE_A, model: LITE_A };
  // 同じモデルならフォールバックではない（false）
  assert.strictEqual(
    content.isLegitSwModelFallback(snap, { usedModel: LITE_A, requestedModel: LITE_A }),
    false, "同一モデルをフォールバック扱いした"
  );
  // requestedModel の宣言が無い応答は旧契約どおり拒否（= false）
  assert.strictEqual(content.isLegitSwModelFallback(snap, { usedModel: otherLite(LITE_A) }), false,
    "requestedModel 欠落を受理対象にした");
  assert.strictEqual(content.isLegitSwModelFallback(snap, {}), false, "usedModel 欠落は false");
  assert.strictEqual(content.isLegitSwModelFallback(null, { usedModel: "x" }), false);
  assert.strictEqual(content.isLegitSwModelFallback(snap, null), false);
  assert.strictEqual(
    content.isLegitSwModelFallback({ engine: "gemini" }, { usedModel: "gemini-3.5-flash-lite" }),
    false, "要求モデル不明は false"
  );
  // 正味のフォールバック宣言のみ true
  assert.strictEqual(
    content.isLegitSwModelFallback(
      { engine: "gemini", requestModel: "gemini-3.5-flash-lite" },
      { usedModel: LITE_A, requestedModel: "gemini-3.5-flash-lite" }
    ),
    true, "BG が同じ要求名を宣言した Lite 切替を拒否した"
  );
});

test("7b. requestedModel 欠落の応答は従来どおり model_mismatch で拒否", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const b = otherLite(snap.requestModel);
  const out = content.acceptBatchTranslationResult(
    snap, it, session,
    { success: true, usedModel: b, translationsKeyed: it.map((x, i) => ({ id: x.requestId, text: "訳" + i })) },
    { source: "test" }
  );
  assert.strictEqual(out.accepted, false, "requestedModel 無しを受理してしまった");
  assert.strictEqual(out.reason, "model_mismatch", JSON.stringify(out));
  assert.strictEqual(content._getState().modelFallbackAcceptCount, 0);
});

test("8. 受理拒否を「永続失敗」と出さない分岐が入っている", () => {
  const fs = require("fs");
  const path = require("path");
  const src = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(src.includes('} else if (err.failureStage === "accept_reject") {'), "accept_reject の専用分岐が無い");
  assert.ok(src.includes("Batch result discarded"), "永続失敗ではないログ文言が無い");
  assert.ok(src.includes("応答を破棄: 現在の状況から自動で再取得します"), "バナーの安抚文言が無い");
});

test("9. 拒否後も inFlight は解放される（字幕が永久に止まらない）", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const st = content._getState();
  const keys = it.map((row) => content.translationInflightKey(row, session.style));
  keys.forEach((k) => st.inFlightTexts.add(k));
  assert.strictEqual(st.inFlightTexts.size, keys.length, "前提: inFlight を用意できない");
  content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, "gemini-3.1-flash", snap.requestModel), { source: "test" }
  );
  assert.strictEqual(st.inFlightTexts.size, 0, "拒否後に inFlight が残留（再要求されず字幕が止まる）");
});

test("10. 受理（フォールバック）後も inFlight は解放される", () => {
  const session = setup();
  const it = batch(session);
  const snap = content.buildBatchAcceptSnapshot(it, session);
  const st = content._getState();
  const b = otherLite(snap.requestModel);
  it.forEach((row) => st.inFlightTexts.add(content.translationInflightKey(row, session.style)));
  const out = content.acceptBatchTranslationResult(
    snap, it, session, keyedResponse(it, b, snap.requestModel), { source: "test" }
  );
  assert.strictEqual(out.accepted, true, JSON.stringify(out));
  assert.strictEqual(st.inFlightTexts.size, 0, "受理後に inFlight が残留");
  assert.strictEqual(content.resolveStoredTranslation(it[0], "kotera"), "訳0", "訳がメモリに入っていない");
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
