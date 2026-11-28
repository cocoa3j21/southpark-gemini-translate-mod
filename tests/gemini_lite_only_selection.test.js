/**
 * Lite 系のみを候補とし、利用可能な Lite を優先順で負荷分散する方針を検証する。
 *  - 非 Lite（gemini-flash-latest / gemini-2.5-flash 等）は新規送信に使わない
 *  - 一覧に出てきた未知の Lite は自動で候補化する（自動更新）
 *  - 全 Lite が一時不可のときは非 Lite に落ちず、空（＝待機・停止）になる
 * 実 API 通信・一覧実取得は行わない（一覧は合成データで模倣）。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");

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
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false } }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/lite" };
global.getComputedStyle = () => ({ position: "relative" });

const sel = require("../gemini_model_selector.js");
const content = require("../content.js");
const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8").replace(/\r\n/g, "\n");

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

const NON_LITE = ["gemini-flash-latest", "gemini-2.5-flash", "gemini-1.0-pro", "deep-research-pro-preview"];
const KNOWN_LITE = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"];
const NEW_LITE = ["gemini-flash-lite-latest", "gemini-2.0-flash-lite", "gemini-3.6-flash-lite"];
const FULL_LIST = NON_LITE.concat(KNOWN_LITE, NEW_LITE);

function listed(ids) {
  return ids.map((id) => ({ name: "models/" + id, supportedGenerationMethods: ["generateContent"] }));
}
function rt(available, extra) {
  return sel.createGeminiModelRuntime(Object.assign({
    activeModelId: null,
    excludedUntil: {},
    unavailableModels: {},
    listCache: { at: Date.now(), availableIds: available.slice(), apiVersion: "v1beta" }
  }, extra || {}));
}

console.log("=== lite-only selection & auto refresh ===\n");

test("1. 交差関数は非 Lite を一切返さない", () => {
  const out = sel.intersectLiteWithApiModels(listed(FULL_LIST));
  assert.deepStrictEqual(out.filter((id) => !sel.isLiteCandidateId(id)), [], "非 Lite が候補化した");
});

test("2. 一覧に出た未知の Lite を自動候補化する（allowlist 更新不要）", () => {
  const out = sel.intersectLiteWithApiModels(listed(FULL_LIST));
  for (const id of NEW_LITE) assert.ok(out.includes(id), id + " が候補化されていない");
});

test("3. 既知 Lite を優先し、未知 Lite は末尾に継ぐ", () => {
  const out = sel.intersectLiteWithApiModels(listed(FULL_LIST));
  assert.strictEqual(out[0], "gemini-flash-lite-latest");
  assert.ok(out.indexOf("gemini-3.5-flash-lite") > out.indexOf("gemini-flash-lite-latest"));
  assert.ok(out.indexOf("gemini-2.5-flash-lite") > out.indexOf("gemini-3.5-flash-lite"));
});

test("4. generateContent 非対応の Lite は候補化しない", () => {
  const api = [{ name: "models/gemini-3.6-flash-lite", supportedGenerationMethods: ["countTokens"] }];
  assert.deepStrictEqual(sel.intersectLiteWithApiModels(api), []);
});

test("5. availableIds に非 Lite があっても eligible から消える", () => {
  const eligible = sel.getEligibleIdsFromRuntime(rt(FULL_LIST));
  assert.ok(eligible.length > 0, "eligible が空");
  assert.deepStrictEqual(eligible.filter((id) => !sel.isLiteCandidateId(id)), []);
});

test("6. 試行順に非 Lite が1つも入らない（非 Lite 宛て generateContent 0件）", () => {
  const order = sel.buildModelAttemptOrder(rt(FULL_LIST), { snapshotModel: "gemini-2.5-flash" });
  assert.ok(order.length >= 3, "試行順が短い: " + order.length);
  assert.deepStrictEqual(order.filter((id) => !sel.isLiteCandidateId(id)), [], "非 Lite が試行順に入った");
});

test("7. Lite が1件だけのときはその1件だけを使う", () => {
  const r = rt(["gemini-flash-latest", "gemini-2.5-flash", "gemini-3.5-flash-lite"]);
  assert.deepStrictEqual(sel.buildModelAttemptOrder(r, {}), ["gemini-3.5-flash-lite"]);
});

test("8. 利用可能な Lite 間で負荷分散する（1本目除外 → 2本目）", () => {
  const r = rt(KNOWN_LITE.concat(NON_LITE));
  const now = Date.now();
  assert.strictEqual(sel.getActiveModelId(r, now), "gemini-3.5-flash-lite");
  sel.excludeModel(r, "gemini-3.5-flash-lite", now + 60000, "rate_limit_short");
  assert.strictEqual(sel.getActiveModelId(r, now), "gemini-2.5-flash-lite");
});

test("9. 全 Lite 一時不可でも非 Lite に落ちない（空＝待機）", () => {
  const r = rt(KNOWN_LITE.concat(NON_LITE));
  const now = Date.now();
  for (const id of KNOWN_LITE) sel.excludeModel(r, id, now + 60000, "server_error");
  assert.strictEqual(sel.pickFirstUsableCandidate(r, sel.getEligibleIdsFromRuntime(r), now), null);
  assert.deepStrictEqual(sel.buildModelAttemptOrder(r, { snapshotModel: "gemini-flash-latest" }), []);
});

test("10. pinEval（評価用）でも非 Lite を新規送信に使わない", () => {
  const order = sel.buildModelAttemptOrder(rt(KNOWN_LITE.concat(NON_LITE)), {
    snapshotModel: "gemini-flash-latest", pinEval: true
  });
  assert.deepStrictEqual(order, ["gemini-3.5-flash-lite"]);
});

test("11. 保存済み activeModelId が非 Lite なら起動時に正規化される", () => {
  const r = sel.createGeminiModelRuntime({
    activeModelId: "gemini-flash-latest",
    listCache: { at: Date.now(), availableIds: KNOWN_LITE.slice() }
  });
  assert.strictEqual(r.activeModelId, null, "非 Lite active が残った");
  assert.strictEqual(r.lastSwitchReason, "reject_non_lite_active");
  assert.strictEqual(sel.getActiveModelId(r), "gemini-3.5-flash-lite");
});

test("12. 一覧由来の未知 Lite の除外記録は保持される（自動更新との整合）", () => {
  const r = rt(NEW_LITE.slice(0, 1));
  sel.excludeModel(r, "gemini-flash-lite-latest", Date.now() + 60000, "rate_limit_short");
  sel.sanitizeRuntimeModels(r);
  assert.strictEqual(sel.isModelExcluded(r, "gemini-flash-lite-latest", Date.now()), true,
    "未知 Lite の除外が消えた（404/429 を無限再試行する）");
});

test("13. content 側の送信モデル既定が Lite になる", () => {
  content._resetState();
  content._setState({ userSettings: {
    engine: "gemini", gemini_key: "k", style: "simple", context_translation_enabled: false,
    gemini_active_model: "gemini-2.5-flash"
  } });
  const name = content.getRequestModelNameForEngine(content._getState().userSettings);
  assert.ok(sel.isLiteCandidateId(name), "非 Lite が送信モデルになった: " + name);
  content._resetState();
});

test("14. background は Lite 版の交差関数だけを呼ぶ", () => {
  assert.ok(!/intersectAllowlistWithApiModels/.test(bgSrc), "bg が旧 intersection を呼んでいる");
  assert.strictEqual((bgSrc.match(/intersectLiteWithApiModels/g) || []).length, 3, "bg の呼出数が違う");
});

test("15. 既存 allowlist / 診断 API は壊さない", () => {
  assert.strictEqual(typeof sel.intersectAllowlistWithApiModels, "function");
  assert.strictEqual(typeof sel.isAllowlistedModelId, "function");
  assert.strictEqual(sel.candidateIdsInOrder().length, 3);
  assert.strictEqual(typeof sel.getDefaultLiteCandidateId(), "string");
});

console.log(`\n${passed} tests passed.`);
