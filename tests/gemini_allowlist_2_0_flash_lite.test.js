/**
 * 許可リストに gemini-2.0-flash-lite を最後尾追加したことの確認（オフライン・モック）
 */
const assert = require("assert");

global.chrome = {
  runtime: { id: "t", onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const sel = require("../gemini_model_selector.js");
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

console.log("=== Gemini allowlist: gemini-2.0-flash-lite ===\n");

const EXPECTED = [
  "gemini-flash-latest",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.0-flash-lite"
];

test("1. 4モデルが許可され、gemini-2.0-flash-lite は最後", () => {
  const ids = sel.candidateIdsInOrder();
  assert.deepStrictEqual(ids, EXPECTED);
  assert.strictEqual(ids[ids.length - 1], "gemini-2.0-flash-lite");
  assert.strictEqual(sel.isAllowlistedModelId("gemini-2.0-flash-lite"), true);
});

test("2. 既存3モデルが除外されると最後に gemini-2.0-flash-lite が選ばれる", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: EXPECTED.slice(), at: 1 }
  });
  const now = Date.now();
  sel.excludeModel(rt, "gemini-flash-latest", now + 60000, "rate_limit_short");
  sel.excludeModel(rt, "gemini-3.5-flash-lite", now + 60000, "rate_limit_short");
  sel.excludeModel(rt, "gemini-2.5-flash", now + 60000, "rate_limit_short");
  const picked = sel.pickFirstUsableCandidate(rt, EXPECTED, now);
  assert.strictEqual(picked, "gemini-2.0-flash-lite");
});

(async () => {
  // 既存3モデルが 503、最後の gemini-2.0-flash-lite で成功するモック
  const seenModels = [];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: EXPECTED.map((id) => ({
            name: `models/${id}`,
            supportedGenerationMethods: ["generateContent"]
          }))
        })
      };
    }
    if (u.includes("generateContent")) {
      const m = u.match(/models\/([^:]+):generateContent/);
      const model = m ? m[1] : "";
      seenModels.push(model);
      if (model !== "gemini-2.0-flash-lite") {
        return {
          ok: false,
          status: 503,
          headers: { get: () => null },
          async text() {
            return JSON.stringify({
              error: { status: "UNAVAILABLE", message: "high demand" }
            });
          }
        };
      }
      return {
        ok: true,
        async json() {
          return {
            candidates: [{
              content: { parts: [{ text: '[{"requestId":"r0_i0_0_0_0","text":"訳"}]' }] }
            }]
          };
        }
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  bg.setGeminiRuntimeForTests({ listCache: { availableIds: EXPECTED.slice(), at: 1 } });

  const meta = [{ requestId: "r0_i0_0_0_0", text: "Hi", cueId: "c1" }];
  const res = await bg.executeGeminiCallWithAdaptiveModel(
    ["Hi"],
    "fake",
    "sys",
    meta,
    false,
    true,
    null,
    null,
    {}
  );

  assert.strictEqual(res.usedModel, "gemini-2.0-flash-lite", `usedModel=${res.usedModel}`);
  assert.deepStrictEqual(seenModels, EXPECTED);
  console.log("  [PASS] 3. 既存3モデル503後に gemini-2.0-flash-lite で成功");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
