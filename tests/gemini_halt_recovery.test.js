/**
 * 停止解除条件（オフライン）
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log("=== Gemini Halt / Unblock Conditions ===\n");

test("1. 正の上限使い切り: excludeUntil 経過で再選択可（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime();
  const until = Date.now() - 1000;
  sel.excludeModel(rt, "gemini-3.5-flash-lite", until, "daily_quota");
  assert.strictEqual(sel.isModelBlocked(rt, "gemini-3.5-flash-lite", Date.now()), false);
  // 非 Lite は一律ブロック（期限切れでも解除しない）
  assert.strictEqual(sel.isModelBlocked(rt, "gemini-flash-latest", Date.now()), true);
});

test("2. free_tier_limit_zero: 時間経過だけでは解除されない（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: ["gemini-3.5-flash-lite"] }
  });
  sel.markModelUnavailable(rt, "gemini-3.5-flash-lite", "free_tier_limit_zero");
  assert.ok(sel.isModelBlocked(rt, "gemini-3.5-flash-lite", Date.now() + 86400000));
  sel.clearModelUnavailable(rt, "gemini-3.5-flash-lite");
  assert.strictEqual(sel.isModelPermanentlyUnavailable(rt, "gemini-3.5-flash-lite"), false);
});

test("3. halt allowlist_empty_intersection は一覧再取得で解除可能", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "allowlist_empty_intersection");
  assert.ok(sel.isGeminiHaltRecoverableByListRefetch(rt));
  assert.ok(!sel.isGeminiHaltRequiresQuotaRecheck(rt));
  sel.clearGeminiHalt(rt);
  assert.ok(!sel.isGeminiHalted(rt));
});

test("4. halt all_allowlisted_blocked は割当再確認が必要", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "all_allowlisted_blocked");
  assert.ok(sel.isGeminiHaltRequiresQuotaRecheck(rt));
  assert.ok(!sel.isGeminiHaltRecoverableByListRefetch(rt));
});

test("4b. halt all_candidates_blocked も再評価で回復し得る", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "all_candidates_blocked");
  assert.ok(sel.isGeminiHaltRequiresQuotaRecheck(rt));
  assert.ok(sel.isGeminiHaltRecoverableByReevaluation(rt));
  assert.ok(!sel.isGeminiHaltRecoverableByListRefetch(rt));
});

test("5. 一覧更新だけでは limit:0 記録を消さない（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"] }
  });
  sel.markModelUnavailable(rt, "gemini-3.5-flash-lite", "free_tier_limit_zero");
  rt.listCache = {
    availableIds: ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"],
    at: Date.now()
  };
  assert.ok(sel.isModelPermanentlyUnavailable(rt, "gemini-3.5-flash-lite"));
  const pick = sel.pickFirstUsableCandidate(rt, rt.listCache.availableIds);
  assert.strictEqual(pick, "gemini-2.5-flash-lite");
});

test("6. APIキー変更で停止状態を引き継がない（Lite のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    apiKeyFingerprint: sel.fingerprintApiKey("AIzaOldKeyExample1234567890"),
    geminiHalt: { active: true, detail: "all_allowlisted_blocked" }
  });
  sel.markModelUnavailable(rt, "gemini-3.5-flash-lite", "free_tier_limit_zero");
  const newFp = sel.fingerprintApiKey("AIzaNewKeyExample0987654321");
  assert.notStrictEqual(rt.apiKeyFingerprint, newFp);
  sel.resetRuntimeForNewApiCredential(rt);
  assert.ok(!sel.isGeminiHalted(rt));
  assert.strictEqual(sel.isModelPermanentlyUnavailable(rt, "gemini-3.5-flash-lite"), false);
});

(async () => {
  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: "models/gemini-flash-lite-latest", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"] }
          ]
        })
      };
    }
    throw new Error(`unexpected: ${url}`);
  };
  global.chrome = {
    runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
    storage: { local: { get: async () => ({}), set: async () => {} } }
  };
  const bg = require("../background.js");
  bg.setGeminiRuntimeForTests({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "allowlist_empty_intersection" },
    apiKeyFingerprint: sel.fingerprintApiKey("AIzaTestKeyForHaltRecovery1234")
  });
  await bg.reconcileGeminiRuntimeForApiKey("AIzaTestKeyForHaltRecovery1234");
  await bg.ensureGeminiActiveFromList("AIzaTestKeyForHaltRecovery1234", { forceListRefetch: true });
  assert.ok(!sel.isGeminiHalted(bg.geminiRuntime));
  assert.strictEqual(bg.getGeminiStandardModelId(), "gemini-flash-lite-latest");
  console.log("  [PASS] 7. 接続テスト相当: 一覧再取得で list-recoverable halt を解除");
  passed++;
  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
