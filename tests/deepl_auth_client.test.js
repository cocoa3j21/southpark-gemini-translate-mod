/**
 * DeepL 認証・接続先（オフライン・fetch モック）
 */
const assert = require("assert");
const deepl = require("../deepl_client.js");

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");
const content = require("../content.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log("=== DeepL Auth / HTTP Client (offline) ===\n");

test("1. Free / Pro の接続先", () => {
  assert.strictEqual(deepl.buildDeepLUsageUrl("free"), "https://api-free.deepl.com/v2/usage");
  assert.strictEqual(deepl.buildDeepLUsageUrl("pro"), "https://api.deepl.com/v2/usage");
  assert.strictEqual(deepl.buildDeepLTranslateUrl("free"), "https://api-free.deepl.com/v2/translate");
  assert.strictEqual(deepl.buildDeepLTranslateUrl("pro"), "https://api.deepl.com/v2/translate");
});

test("2. 認証ヘッダー（キー本体のみ）", () => {
  const h = deepl.buildDeepLAuthorizationHeader("abc-123:fx");
  assert.strictEqual(h.Authorization, "DeepL-Auth-Key abc-123:fx");
});

test("3. ヘッダー貼り付けの正規化", () => {
  const n = deepl.normalizeDeepLAuthKeyInput("Authorization: DeepL-Auth-Key my-secret-key");
  assert.strictEqual(n.ok, true);
  assert.strictEqual(n.key, "my-secret-key");
  const n2 = deepl.normalizeDeepLAuthKeyInput("DeepL-Auth-Key only-key");
  assert.strictEqual(n2.ok, true);
  assert.strictEqual(n2.key, "only-key");
});

test("4. 二重接頭辞・Bearer は拒否", () => {
  assert.strictEqual(
    deepl.normalizeDeepLAuthKeyInput("DeepL-Auth-Key DeepL-Auth-Key x").ok,
    false
  );
  assert.strictEqual(deepl.normalizeDeepLAuthKeyInput("Bearer raw-key").ok, false);
});

test("5. 前後空白除去", () => {
  const n = deepl.normalizeDeepLAuthKeyInput("  key-with-spaces  ");
  assert.strictEqual(n.key, "key-with-spaces");
});

test("6. 403 / 456 は再試行不可", () => {
  assert.strictEqual(deepl.classifyDeepLHttpStatus(403).isRetryable, false);
  assert.strictEqual(deepl.classifyDeepLHttpStatus(456).isRetryable, false);
  assert.strictEqual(deepl.classifyDeepLHttpStatus(403).kind, "deepl_auth");
  assert.strictEqual(deepl.classifyDeepLHttpStatus(456).kind, "deepl_quota");
  const e403 = deepl.createDeepLHttpError(403, null);
  const batch = bg.buildBatchErrorResponse(e403);
  assert.strictEqual(batch.isRetryable, false);
  assert.strictEqual(batch.deeplErrorKind, "deepl_auth");
});

test("7. エラーメッセージにキー本体を含めない", () => {
  const hint = deepl.redactDeepLKeyHint("super-secret-auth-key-xyz");
  assert.ok(!hint.includes("super-secret"));
  assert.ok(hint.startsWith("len"));
});

test("8. TRANSLATION_REVISION は据え置き（REV 11）", () => {
  assert.strictEqual(content.TRANSLATION_REVISION, 11);
});

(async () => {
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (String(url).includes("/v2/usage")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ character_count: 120, character_limit: 500000 })
      };
    }
    if (String(url).includes("/v2/translate")) {
      const parsed = JSON.parse(String(opts.body || "{}"));
      const texts = Array.isArray(parsed.text) ? parsed.text : [];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          translations: texts.map((t, i) => ({ text: `訳${i}:${t}` }))
        })
      };
    }
    throw new Error(`unexpected url ${url}`);
  };

  const usageRes = await bg.handleTestApiKey({
    engine: "deepl",
    apiKey: "test-key-abc",
    apiType: "free"
  });
  assert.ok(usageRes.message.includes("120"));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].opts.method, "GET");
  assert.strictEqual(calls[0].opts.headers.Authorization, "DeepL-Auth-Key test-key-abc");
  assert.ok(!calls[0].url.includes("auth_key"));
  assert.ok(!String(calls[0].opts.body || "").includes("auth_key"));

  calls.length = 0;
  const translated = await bg.translateWithDeepL(["Hello"], "test-key-abc", "pro", "JA", null);
  assert.strictEqual(translated.length, 1);
  assert.ok(translated[0].includes("Hello"));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, "https://api.deepl.com/v2/translate");
  assert.strictEqual(calls[0].opts.headers.Authorization, "DeepL-Auth-Key test-key-abc");
  assert.strictEqual(calls[0].opts.method, "POST");
  assert.strictEqual(calls[0].opts.headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[0].opts.body);
  assert.deepStrictEqual(body.text, ["Hello"]);
  assert.strictEqual(body.target_lang, "JA");
  assert.strictEqual(body.source_lang, "EN");
  assert.ok(!calls[0].opts.body.includes("auth_key"));
  assert.ok(!String(calls[0].url).includes("auth_key"));

  console.log("  [PASS] 9. 接続テストは GET・翻訳は JSON POST（auth_key なし）");
  passed++;

  calls.length = 0;
  const batch = await bg.handleTranslateBatch({
    engine: "deepl",
    apiKey: "test-key-abc",
    apiType: "free",
    texts: ["Line A", "Line B"],
    lineMeta: [
      { requestId: "rid-0", id: "c0" },
      { requestId: "rid-1", id: "c1" }
    ],
    style: "simple",
    targetLang: "JA",
    translationRevision: 11
  });
  assert.strictEqual(batch.translationsKeyed.length, 2);
  assert.strictEqual(batch.translationsKeyed[0].id, "rid-0");
  assert.strictEqual(batch.translationsKeyed[1].id, "rid-1");
  assert.ok(batch.translationsKeyed[0].text.includes("Line A"));
  assert.strictEqual(calls.length, 1);
  const batchBody = JSON.parse(calls[0].opts.body);
  assert.deepStrictEqual(batchBody.text, ["Line A", "Line B"]);

  console.log("  [PASS] 11. handleTranslateBatch: 複数 text・requestId 順序維持");
  passed++;

  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount++;
    return { ok: true, status: 200, json: async () => ({ translations: [] }) };
  };
  try {
    await bg.translateWithDeepL(["  "], "k", "free", "JA", null);
    assert.fail("empty text should throw");
  } catch (e) {
    assert.strictEqual(fetchCount, 0);
    assert.strictEqual(e.deeplErrorKind, "deepl_bad_request");
  }
  console.log("  [PASS] 12. 空テキストは fetch しない");
  passed++;

  global.fetch = async (url, opts) => {
    if (String(url).includes("/v2/translate")) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ message: "The text field is required." })
      };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  try {
    await bg.translateWithDeepL(["Hello"], "k", "free", "JA", null);
    assert.fail("400 expected");
  } catch (e) {
    assert.strictEqual(e.deeplErrorKind, "deepl_bad_request");
    const resp = bg.buildBatchErrorResponse(e);
    assert.strictEqual(resp.isRetryable, false);
  }
  console.log("  [PASS] 13. 400 は再試行不可");
  passed++;

  global.fetch = async (url) => {
    if (String(url).includes("/v2/usage")) {
      return { ok: false, status: 456, json: async () => ({ message: "Quota exceeded" }) };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  try {
    await bg.handleTestApiKey({ engine: "deepl", apiKey: "k", apiType: "free" });
    assert.fail("expected 456");
  } catch (e) {
    assert.strictEqual(e.deeplErrorKind, "deepl_quota");
    assert.ok(!e.message.includes("k"));
  }
  console.log("  [PASS] 10. 456 を使用量上限として扱う");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
