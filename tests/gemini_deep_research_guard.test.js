/**
 * deep-research-pro-preview 排除・limit:0・送信ゲート（オフライン）
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const sel = require("../gemini_model_selector.js");
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures/gemini_deep_research_limit_zero_429.json"),
    "utf8"
  )
);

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

console.log("=== Deep Research / Limit Zero Guard ===\n");

const DEEP = "deep-research-pro-preview";

test("1. 一覧に deep-research があっても許可リスト積集合には入らない（Lite のみ）", () => {
  const api = [
    { name: `models/${DEEP}`, supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] }
  ];
  const out = sel.intersectAllowlistWithApiModels(api);
  assert.deepStrictEqual(out, [], "非 Lite は allowlist 積集合に入らない");
  assert.ok(!out.includes(DEEP));
  assert.ok(out.every((id) => sel.isLiteCandidateId(id)), "積集合は Lite のみ");
});

test("2. 保存 active が deep-research なら起動時に無効化", () => {
  const rt = sel.createGeminiModelRuntime({ activeModelId: DEEP });
  assert.strictEqual(rt.activeModelId, null);
  assert.ok(!sel.isAllowlistedModelId(DEEP));
});

test("3. 実ログの limit:0 は daily_quota ではなく free_tier_limit_zero", () => {
  const body = JSON.stringify(fixture);
  const cls = sel.classifyGeminiHttpError(429, body);
  assert.strictEqual(cls.kind, "free_tier_limit_zero");
  assert.strictEqual(cls.permanentUnavailable, true);
  const dailyBody = JSON.stringify({
    error: { message: "Quota exceeded for metric GenerateRequestsPerDay limit: 50" }
  });
  const daily = sel.classifyGeminiHttpError(429, dailyBody);
  assert.strictEqual(daily.kind, "daily_quota");
  assert.notStrictEqual(daily.kind, "free_tier_limit_zero");
});

test("4. limit:0 モデルは retry 経過だけでは unblock しない（非 Lite は元々候補外）", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: ["gemini-3.5-flash-lite", DEEP] }
  });
  sel.markModelUnavailable(rt, DEEP, "free_tier_limit_zero");
  assert.ok(sel.isModelPermanentlyUnavailable(rt, DEEP));
  assert.ok(sel.isModelBlocked(rt, DEEP));
  const pick = sel.pickFirstUsableCandidate(rt, ["gemini-3.5-flash-lite", DEEP]);
  assert.strictEqual(pick, "gemini-3.5-flash-lite");
});

test("5. 許可候補なしでは attempt order が空", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: [] }
  });
  sel.markModelUnavailable(rt, "gemini-flash-latest", "free_tier_limit_zero");
  sel.markModelUnavailable(rt, "gemini-2.5-flash-lite", "free_tier_limit_zero");
  sel.markModelUnavailable(rt, "gemini-2.5-flash", "free_tier_limit_zero");
  const order = sel.buildModelAttemptOrder(rt, { snapshotModel: DEEP });
  assert.deepStrictEqual(order, []);
});

test("6. snapshot が deep-research でも試行順に含めない（非 Lite も同様に除外）", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: ["gemini-flash-latest", "gemini-3.5-flash-lite"] }
  });
  const order = sel.buildModelAttemptOrder(rt, { snapshotModel: DEEP });
  assert.deepStrictEqual(order, ["gemini-3.5-flash-lite"]);
});

(async () => {
  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        async json() {
          return {
            models: [
              { name: `models/${DEEP}`, supportedGenerationMethods: ["generateContent"] }
            ]
          };
        }
      };
    }
    throw new Error(`unexpected generate call: ${url}`);
  };
  global.chrome = {
    runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  };
  const bg = require("../background.js");
  bg.setGeminiRuntimeForTests({ activeModelId: DEEP });
  let generateCalled = false;
  try {
    await bg.prepareGeminiTranslationGate("key", DEEP);
    await bg.handleTranslateBatch({
      engine: "gemini",
      apiKey: "key",
      texts: ["Hello"],
      style: "simple",
      modelName: DEEP,
      lineMeta: [{ requestId: "r1", id: "1" }]
    });
    generateCalled = true;
  } catch (_e) {
    // expected when all blocked
  }
  assert.strictEqual(generateCalled, false, "eligible 空で generate を呼ばない");
  const rt = bg.geminiRuntime;
  assert.ok(sel.isGeminiHalted(rt) || !sel.getActiveModelId(rt));
  console.log("  [PASS] 7. 許可候補なしでは handleTranslateBatch は API 送信しない");
  passed++;
  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
