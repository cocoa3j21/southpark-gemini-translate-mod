/**
 * A: 429 が keyed 解析に入らない / 日次上限の RetryInfo 除外
 * B: invalid_row 診断・解析失敗の再試行抑止・並行時の model 混同なし
 */
const assert = require("assert");

const contract = require("../batch_response_contract.js");
const sel = require("../gemini_model_selector.js");

let fetchCalls = 0;
global.fetch = async (url) => {
  fetchCalls++;
  const u = String(url);
  if (u.includes("gemini-3.5-flash-lite:")) {
    const body = JSON.stringify({
      error: {
        code: 429,
        message: "Quota exceeded for metric GenerateRequestsPerDay",
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay: "58226s"
          }
        ]
      }
    });
    return { ok: false, status: 429, headers: { get: () => null }, async text() { return body; } };
  }
  if (u.includes("gemini-2.5-flash-lite:")) {
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{
            content: {
              parts: [{ text: '[{"requestId":"rid1"}]' }]
            }
          }]
        };
      }
    };
  }
  return { ok: false, status: 500, async text() { return '{"error":{"message":"unknown"}}'; } };
};

global.chrome = {
  runtime: { onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");

let passed = 0;
function test(name, fn) {
  return (async () => {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (e) {
      console.error(`  [FAIL] ${name}`, e);
      process.exit(1);
    }
  })();
}

console.log("=== Gemini Error / Parse Guard ===\n");

(async () => {
  await test("1. 429 エラー JSON は keyed 解析で error_json_in_response", () => {
    const errBody = JSON.stringify({
      error: {
        code: 429,
        message: "Quota exceeded for metric GenerateRequestsPerDay",
        details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "10s" }]
      }
    });
    const out = contract.parseGeminiKeyedTranslationResponse(errBody, ["r1"]);
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.reason, "error_json_in_response");
  });

  await test("2. 正常 keyed 応答は受理", () => {
    const raw = JSON.stringify([{ requestId: "r1", text: "訳文" }]);
    const out = contract.parseGeminiKeyedTranslationResponse(raw, ["r1"]);
    assert.strictEqual(out.ok, true);
  });

  await test("3. invalid_row は理由を区別（空 text / 型違い）", () => {
    const emptyText = JSON.stringify([{ requestId: "r1", text: "  " }]);
    const o1 = contract.parseGeminiKeyedTranslationResponse(emptyText, ["r1"]);
    assert.strictEqual(o1.reason, "invalid_row");
    assert.strictEqual(o1.rowIssue.issue, "empty_text");

    const badType = JSON.stringify([{ requestId: "r1", text: 42 }]);
    const o2 = contract.parseGeminiKeyedTranslationResponse(badType, ["r1"]);
    assert.strictEqual(o2.rowIssue.issue, "text_wrong_type");
    assert.strictEqual(o2.rowIssue.valueType, "number");
  });

  await test("4. keyed 解析失敗は isRetryable false", () => {
    const err = new Error("翻訳データの解析に失敗しました (invalid_row)");
    err.failureStage = "gemini_keyed_parse";
    err.parseReason = "invalid_row";
    err.isRetryable = false;
    const cls = bg.classifyError(err);
    assert.strictEqual(cls.isRetryable, false);
  });

  await test("5. lite 日次429→次のlite 不正応答: 送信2回・最終モデル一致・再試行不可", async () => {
    fetchCalls = 0;
    const now = Date.now();
    bg.setGeminiRuntimeForTests({
      activeModelId: "gemini-3.5-flash-lite",
      listCache: {
        availableIds: ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"]
      }
    });
    const lineMeta = [{ requestId: "rid1", id: "1", speaker: null, multiSpeaker: false }];
    try {
      await bg.executeGeminiCallWithAdaptiveModel(
        ["Hello"],
        "fake-key",
        "sys",
        lineMeta,
        false,
        true,
        null,
        null,
        { snapshotModel: "gemini-3.5-flash-lite" }
      );
      assert.fail("expected throw");
    } catch (e) {
      assert.strictEqual(fetchCalls, 2);
      assert.strictEqual(e.attemptedModelId, "gemini-2.5-flash-lite");
      assert.strictEqual(e.parseReason, "invalid_row");
      assert.strictEqual(e.failureStage, "gemini_keyed_parse");
      assert.strictEqual(e.isRetryable, false);
      assert.deepStrictEqual(e.geminiModelsAttempted, ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"]);
      assert.strictEqual(e.geminiHttpSendCount, 2);
      const until = bg.geminiRuntime.excludedUntil.get("gemini-3.5-flash-lite");
      assert.ok(typeof until === "number");
      assert.ok(until > now + 58000 * 1000);
    }
  });

  await test("6. RetryInfo 58226s で日次上限分類に再試行時刻", () => {
    const body = JSON.stringify({
      error: {
        message: "Quota exceeded for metric GenerateRequestsPerDay limit: 20",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "58226s" }]
      }
    });
    const cls = sel.enrichClassificationWithRetry(sel.classifyGeminiHttpError(429, body), body, null);
    assert.strictEqual(cls.kind, "daily_quota");
    assert.strictEqual(cls.retryAfterMs, 58226000);
    assert.ok(cls.excludeUntilMs > Date.now() + 58000 * 1000);
  });

  console.log(`\nResult: ${passed} passed`);
})();
