/**
 * eligible_empty halt + 一覧更新後の再評価（生成 API なし）
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const IDS = sel.candidateIdsInOrder();
const LATER = Date.now() + 3600000;

console.log("=== Gemini Halt Reeval ===\n");

test("1. eligible_empty は一覧再取得・再評価の回復対象", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "eligible_empty");
  assert.ok(sel.isGeminiHaltRecoverableByListRefetch(rt));
  assert.ok(sel.isGeminiHaltRecoverableByReevaluation(rt));
});

test("2. ユーザー再現: halt 残存・積集合3・1件 excluded・2件選択可（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "eligible_empty" },
    listCache: { availableIds: IDS, at: 1 }
  });
  const past = Date.now() - 1000;
  sel.excludeModel(rt, "gemini-flash-lite-latest", LATER, "daily_quota");
  assert.ok(sel.isModelExcluded(rt, "gemini-flash-lite-latest", past));

  const picked = sel.reevaluateHaltAndPick(rt, IDS, Date.now());
  assert.strictEqual(picked, "gemini-3.5-flash-lite");
  assert.strictEqual(rt.activeModelId, "gemini-3.5-flash-lite");
  assert.ok(!sel.isGeminiHalted(rt));
  assert.ok(sel.isModelExcluded(rt, "gemini-flash-lite-latest", Date.now()));
  assert.strictEqual(
    rt.excludedUntil.get("gemini-flash-lite-latest"),
    LATER
  );
});

test("3. 全ブロック時は halt 解除・選択しない", () => {
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "eligible_empty" }
  });
  const now = Date.now();
  for (const id of IDS) {
    sel.excludeModel(rt, id, now + 999999, "daily_quota");
  }
  const picked = sel.reevaluateHaltAndPick(rt, IDS, now);
  assert.strictEqual(picked, null);
  assert.ok(sel.isGeminiHalted(rt));
  assert.strictEqual(rt.geminiHalt.detail, "all_allowlisted_blocked");
});

test("4. all_candidates_blocked は再評価の回復対象", () => {
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked" },
    listCache: { availableIds: IDS, at: 1 }
  });
  assert.ok(sel.isGeminiHaltRecoverableByReevaluation(rt));
});

test("5. 実測相当: 除外期限切れ + all_candidates_blocked → 解除・選択（Lite のみ）", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked", since: now - 17 * 3600000 },
    listCache: { availableIds: IDS, at: 1 },
    excludedUntil: {
      "gemini-flash-lite-latest": now - 16 * 3600000,
      "gemini-3.5-flash-lite": now - 24 * 3600000,
      "gemini-2.5-flash-lite": now - 35 * 3600000
    }
  });
  const picked = sel.reevaluateHaltAndPick(rt, IDS, now);
  assert.strictEqual(picked, "gemini-flash-lite-latest");
  assert.strictEqual(rt.activeModelId, "gemini-flash-lite-latest");
  assert.ok(!sel.isGeminiHalted(rt));
});

test("6. 除外期限内は停止維持（detail は all_allowlisted_blocked に正規化）", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked" },
    listCache: { availableIds: IDS, at: 1 }
  });
  for (const id of IDS) {
    sel.excludeModel(rt, id, now + 3600000, "daily_quota");
  }
  const picked = sel.reevaluateHaltAndPick(rt, IDS, now);
  assert.strictEqual(picked, null);
  assert.ok(sel.isGeminiHalted(rt));
  assert.strictEqual(rt.geminiHalt.detail, "all_allowlisted_blocked");
});

test("7. unavailableModels が残る場合は停止維持（Lite のみ）", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked" },
    listCache: { availableIds: IDS, at: 1 },
    unavailableModels: {
      "gemini-flash-lite-latest": { reason: "free_tier_limit_zero", since: 1 },
      "gemini-3.5-flash-lite": { reason: "free_tier_limit_zero", since: 1 },
      "gemini-2.5-flash-lite": { reason: "free_tier_limit_zero", since: 1 }
    }
  });
  const picked = sel.reevaluateHaltAndPick(rt, IDS, now);
  assert.strictEqual(picked, null);
  assert.ok(sel.isGeminiHalted(rt));
  assert.ok(sel.isModelPermanentlyUnavailable(rt, "gemini-flash-lite-latest"));
});

test("8. limit:0 は再評価でも解除しない（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "eligible_empty" }
  });
  sel.markModelUnavailable(rt, "gemini-flash-lite-latest", "free_tier_limit_zero");
  sel.markModelUnavailable(rt, "gemini-3.5-flash-lite", "free_tier_limit_zero");
  const picked = sel.reevaluateHaltAndPick(
    rt,
    ["gemini-flash-lite-latest"],
    Date.now()
  );
  assert.strictEqual(picked, null);
  assert.ok(sel.isModelPermanentlyUnavailable(rt, "gemini-flash-lite-latest"));
});

(async () => {
  let genCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: IDS.map((id) => ({
            name: `models/${id}`,
            supportedGenerationMethods: ["generateContent"]
          }))
        })
      };
    }
    if (String(url).includes("generateContent")) {
      genCalls++;
      throw new Error("generate should not run");
    }
    throw new Error(`unexpected ${url}`);
  };

  bg.setGeminiRuntimeForTests({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked" },
    listCache: { availableIds: IDS, at: 1 },
    excludedUntil: {
      "gemini-flash-lite-latest": Date.now() - 1000,
      "gemini-3.5-flash-lite": Date.now() - 2000,
      "gemini-2.5-flash-lite": Date.now() - 3000
    }
  });

  const res = await bg.handleTestApiKey({ engine: "gemini", apiKey: "fake-key" });
  assert.strictEqual(res.activeModel, "gemini-flash-lite-latest");
  assert.ok(!bg.geminiRuntime.geminiHalt.active);
  assert.strictEqual(genCalls, 0);
  console.log("  [PASS] 9. all_candidates_blocked 実測相当: 接続テストで再評価・選択");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
