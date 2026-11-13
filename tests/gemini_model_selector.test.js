/**
 * Gemini 許可リスト・エラー分類（オフライン）
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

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

console.log("=== Gemini Model Selector ===\n");

test("1. 候補順は許可リスト定義順", () => {
  const ids = sel.candidateIdsInOrder();
  assert.deepStrictEqual(ids, [
    "gemini-flash-latest",
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash",
    "gemini-2.0-flash-lite"
  ]);
});

test("2. 一覧 API との積集合（generateContent のみ）", () => {
  const api = [
    { name: "models/gemini-flash-latest", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-2.0-flash-lite", supportedGenerationMethods: ["generateContent"] },
    { name: "models/gemini-ultra-foo", supportedGenerationMethods: ["generateContent"] }
  ];
  const out = sel.intersectAllowlistWithApiModels(api);
  assert.deepStrictEqual(out, ["gemini-flash-latest", "gemini-3.5-flash-lite", "gemini-2.0-flash-lite"]);
});

test("2b. 候補パイプライン要約", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: ["gemini-flash-latest"] }
  });
  sel.markModelUnavailable(rt, "gemini-flash-latest", "free_tier_limit_zero");
  const report = sel.buildCandidatePipelineReport(rt, {
    ok: true,
    rawCount: 40,
    intersectionIds: ["gemini-flash-latest", "gemini-2.5-flash-lite"],
    pageCount: 1
  });
  assert.strictEqual(report.intersectionIds.length, 2);
  assert.ok(report.blocks.some((b) => b.id === "gemini-flash-latest"));
  assert.ok(sel.formatPipelineReportShort(report).includes("除外="));
});

test("3. 日次上限と認証を区別", () => {
  const daily = sel.classifyGeminiHttpError(429, JSON.stringify({
    error: { message: "Quota exceeded for metric GenerateRequestsPerDay" }
  }));
  assert.strictEqual(daily.kind, "daily_quota");
  assert.strictEqual(daily.switchable, true);

  const auth = sel.classifyGeminiHttpError(403, JSON.stringify({
    error: { message: "API key invalid" }
  }));
  assert.strictEqual(auth.kind, "auth_failure");
  assert.strictEqual(auth.switchable, false);

  const missing = sel.classifyGeminiHttpError(404, '{"error":{"message":"model not found"}}');
  assert.strictEqual(missing.kind, "model_inaccessible");
});

test("4. 成功中は active を維持（許可リスト内のみ）", () => {
  const rt = sel.createGeminiModelRuntime({
    activeModelId: "gemini-3.5-flash-lite",
    listCache: { availableIds: ["gemini-3.5-flash-lite"] }
  });
  assert.strictEqual(sel.getActiveModelId(rt), "gemini-3.5-flash-lite");
});

test("5. RetryInfo から再試行時刻を付与（日次上限の固定6h推測なし）", () => {
  const body = JSON.stringify({
    error: {
      message: "Quota exceeded for metric GenerateRequestsPerDay",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "120s" }]
    }
  });
  const cls = sel.enrichClassificationWithRetry(
    sel.classifyGeminiHttpError(429, body),
    body,
    null
  );
  assert.strictEqual(cls.kind, "daily_quota");
  assert.strictEqual(cls.retryAfterMs, 120000);
  assert.ok(cls.quotaRetryAt > Date.now());
});

test("6. 評価 requestId は eval pin 対象", () => {
  const meta = [{ requestId: "eval-tuning-0-off" }, { requestId: "eval-tuning-0-on" }];
  assert.strictEqual(sel.batchIsContextEvalComparison(meta), true);
  assert.strictEqual(sel.batchIsContextEvalComparison([{ requestId: "line-1" }]), false);
});

console.log(`\nResult: ${passed} passed`);
