/**
 * 一時除外状況の実測（transientExclusions）を検証する。
 * selector 側に summarizeActiveTransientExclusions が無く、従来この欄は常に空だった。
 * cooling の理由切り分け（rate_limit_short≈60秒 / server_error=90秒 / 不明は最長15分）に使う。
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} }
  },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");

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

// bg 側の intersection は Lite のみを通すため、テストの一覧も Lite 全集で模倣する
// （未知の Lite を1件含めて、自動候補化も同時に検証する）
const IDS = ["gemini-3.5-flash-lite", "gemini-2.0-flash-lite", "gemini-flash-lite-latest"];

function setup(patch) {
  bg.setGeminiRuntimeForTests(Object.assign({
    // activeModelId を一覧内（Lite）にすると、bgActivateGeminiModel の allowlist 判定で
    // 除外済みの active が復活してしまい、full-block 再現できないため初期値は空にする
    activeModelId: null,
    excludedUntil: {},
    unavailableModels: {},
    geminiHalt: { active: false, reason: null, since: null, detail: null },
    listCache: { at: Date.now(), availableIds: IDS.slice(), apiVersion: "v1beta" }
  }, patch || {}));
}

console.log("=== background transient exclusion diag ===\n");

test("1. selector に本実装があり、bg のフォールバックより優先される", () => {
  // 期待値変更（P0-1）: 旧テストは「selector に関数が無く bg フォールバックが常に [] を返す」を固定していた。
  // 本実装を selector へ昇格させたため、関数が存在し bg の分岐は安全網（importScripts 失敗時）に縮退する。
  assert.strictEqual(typeof sel.summarizeActiveTransientExclusions, "function");
});

test("2. 除外なしなら空配列", () => {
  setup();
  const snap = bg.getGeminiModelStatusSnapshot();
  assert.deepStrictEqual(snap.transientExclusions, []);
});

test("3. 除外中なら modelId / untilIso / remainMs / switchReason が出る", () => {
  const until = Date.now() + 60000;
  setup({ excludedUntil: { [IDS[0]]: until }, lastSwitchReason: "rate_limit_short" });
  const rows = bg.getGeminiModelStatusSnapshot().transientExclusions;
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].modelId, IDS[0]);
  assert.strictEqual(rows[0].switchReason, "rate_limit_short");
  assert.ok(rows[0].remainMs > 50000 && rows[0].remainMs <= 60000, "remainMs=" + rows[0].remainMs);
  assert.strictEqual(new Date(rows[0].untilIso).getTime(), until);
});

test("4. 全候補除外は一覧と同じ件数を列挙（cooling の条件と一致）", () => {
  const until = Date.now() + 90000;
  const excluded = {};
  for (const id of IDS) excluded[id] = until;
  setup({ excludedUntil: excluded });
  const snap = bg.getGeminiModelStatusSnapshot();
  assert.strictEqual(snap.transientExclusions.length, IDS.length);
  const cool = bg.evaluateModelsCooling(Date.now());
  assert.strictEqual(cool.cooling, true);
});

test("5. 期限切れ除外は列挙しない", () => {
  setup({ excludedUntil: { [IDS[0]]: Date.now() - 1000 } });
  assert.deepStrictEqual(bg.getGeminiModelStatusSnapshot().transientExclusions, []);
});

test("6. 永久除外（unavailableModels）は一時除外に出さない", () => {
  setup({
    excludedUntil: { [IDS[0]]: Date.now() + 60000 },
    unavailableModels: { [IDS[1]]: { reason: "404_not_found" } }
  });
  const rows = bg.getGeminiModelStatusSnapshot().transientExclusions;
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].modelId, IDS[0]);
});

test("7. 一覧キャッシュ無し（eligible 空）は空配列＝別系統の切り分けに使える", () => {
  setup({ listCache: null });
  assert.deepStrictEqual(bg.getGeminiModelStatusSnapshot().transientExclusions, []);
});

test("8. eligibleIds と candidates は従来どおり返る", () => {
  setup();
  const snap = bg.getGeminiModelStatusSnapshot();
  assert.deepStrictEqual(snap.eligibleIds, IDS);
  assert.ok(Array.isArray(snap.candidates) && snap.candidates.length >= IDS.length);
});

test("9. cooling の待機は除外実時間に追随する（旧300秒丸めをやめ、空振りを解消）", () => {
  const until = Date.now() + 15 * 60 * 1000; // daily_quota のフォールバック長
  const excluded = {};
  for (const id of IDS) excluded[id] = until;
  setup({ excludedUntil: excluded });
  const cool = bg.evaluateModelsCooling(Date.now());
  assert.strictEqual(cool.cooling, true);
  assert.ok(cool.retryAfterMs > 800000 && cool.retryAfterMs <= 900000, "retryAfterMs=" + cool.retryAfterMs);
});

test("10. 待機は 5秒下限・20分上限に収まる", () => {
  const soon = {};
  const now = Date.now();
  for (const id of IDS) soon[id] = now + 1000;
  setup({ excludedUntil: soon });
  assert.strictEqual(bg.evaluateModelsCooling(Date.now()).retryAfterMs, 5000);

  const far = {};
  const now2 = Date.now();
  for (const id of IDS) far[id] = now2 + 30 * 60 * 1000;
  setup({ excludedUntil: far });
  assert.strictEqual(bg.evaluateModelsCooling(Date.now()).retryAfterMs, 20 * 60 * 1000);
});

test("11. 候補別の除外理由が bg 経由で観測できる（switchReason は 1 スロットのまま）", () => {
  setup({ excludedUntil: {} });
  const rt = bg.geminiRuntime;
  const now = Date.now();
  sel.excludeModel(rt, IDS[0], now + 32129000, "daily_quota");
  sel.excludeModel(rt, IDS[1], now + 90000, "server_error");
  const rows = bg.getGeminiModelStatusSnapshot().transientExclusions;
  assert.strictEqual(rows.length, 2, "列挙数が違う: " + rows.length);
  const byId = Object.fromEntries(rows.map((r) => [r.modelId, r.reason]));
  assert.strictEqual(byId[IDS[0]], "daily_quota");
  assert.strictEqual(byId[IDS[1]], "server_error");
  assert.strictEqual(new Set(rows.map((r) => r.switchReason)).size, 1,
    "switchReason が候補ごとに別値になっている（既存 1 スロット設計の変更）");
});

console.log(`\n${passed} tests passed.`);
