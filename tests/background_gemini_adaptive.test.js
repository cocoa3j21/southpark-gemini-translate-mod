/**
 * background 側のモデル切替（fetch モック・オフライン）
 */
const assert = require("assert");

global.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/models?")) {
    return {
      ok: true,
      async json() {
        return {
          models: [
            { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] }
          ]
        };
      }
    };
  }
  if (u.includes("gemini-flash-latest")) {
    return { ok: false, status: 404, async text() { return '{"error":{"message":"model not found"}}'; } };
  }
  if (u.includes("gemini-3.5-flash-lite")) {
    return {
      ok: true,
      status: 200,
      async json() {
        return { candidates: [{ content: { parts: [{ text: '[{"requestId":"rid1","text":"ok"}]' }] } }] };
      }
    };
  }
  return { ok: false, status: 500, async text() { return '{"error":{"message":"unknown"}}'; } };
};

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const sel = require("../gemini_model_selector.js");
const bg = require("../background.js");

(async () => {
  bg.setGeminiRuntimeForTests({
    listCache: {
      availableIds: ["gemini-flash-latest", "gemini-3.5-flash-lite"]
    }
  });
  const lineMeta = [{ requestId: "rid1", id: "1", speaker: null, multiSpeaker: false }];
  const res = await bg.executeGeminiCallWithAdaptiveModel(
    ["Hello"],
    "fake-key",
    "sys",
    lineMeta,
    false,
    true,
  null,
    null,
    { snapshotModel: "gemini-flash-latest" }
  );
  assert.strictEqual(res.usedModel, "gemini-3.5-flash-lite");
  assert.strictEqual(bg.getGeminiStandardModelId(), "gemini-3.5-flash-lite");
  console.log("[PASS] adaptive switch on 404");
  console.log("\nResult: 1 passed");
})().catch((e) => {
  console.error("[FAIL]", e);
  process.exit(1);
});
