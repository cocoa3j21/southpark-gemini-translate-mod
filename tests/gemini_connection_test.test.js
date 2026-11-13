/**
 * 接続テスト表示（一覧・選択の区別）モック
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");

let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log("=== Gemini Connection Test UX ===\n");

(async () => {
  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] }
          ]
        })
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  bg.setGeminiRuntimeForTests({});
  const ok = await bg.handleTestApiKey({ engine: "gemini", apiKey: "fake-key" });
  assert.ok(ok.message.includes("接続成功・モデル選択済み"));
  assert.strictEqual(ok.activeModel, "gemini-flash-latest");
  assert.ok(!ok.message.includes("null"));
  await test("1. 選択成功時は翻訳可能扱いにしない明示文言", async () => {});

  global.fetch = async () => {
    throw new Error("network down");
  };
  try {
    await bg.handleTestApiKey({ engine: "gemini", apiKey: "fake-key" });
    assert.fail("expected list failure");
  } catch (e) {
    assert.ok(e.message.includes("一覧取得失敗"));
  }
  await test("2. 一覧取得失敗", async () => {});

  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: "models/deep-research-pro-preview", supportedGenerationMethods: ["generateContent"] }
          ]
        })
      };
    }
    throw new Error("unexpected");
  };
  try {
    await bg.handleTestApiKey({ engine: "gemini", apiKey: "fake-key" });
    assert.fail("expected empty intersection");
  } catch (e) {
    assert.ok(e.message.includes("利用可能候補なし"));
  }
  await test("3. 積集合空は成功扱いにしない", async () => {});

  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] }
          ]
        })
      };
    }
    throw new Error("unexpected");
  };
  bg.setGeminiRuntimeForTests({
    unavailableModels: { "gemini-flash-latest": { reason: "free_tier_limit_zero", since: 1 } },
    listCache: null
  });
  try {
    await bg.handleTestApiKey({ engine: "gemini", apiKey: "fake-key" });
    assert.fail("expected blocked");
  } catch (e) {
    assert.ok(e.message.includes("翻訳モデル未選択"));
    assert.ok(e.message.includes("free_tier_limit_zero") || e.message.includes("除外="));
  }
  await test("4. 積集合あり・全ブロックは未選択エラー", async () => {});

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
