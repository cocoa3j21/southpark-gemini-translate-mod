/**
 * RPC 失敗表示（429 日次上限が「空結果」に化けない）
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const bg = require("../background.js");
const content = require("../content.js");

let passed = 0;
function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

console.log("=== RPC Error Display ===\n");

test("1. background は success:false に error フィールドを付与", () => {
  const err = new Error('(429) {"error":{"message":"Quota exceeded for metric GenerateRequestsPerDay"}}');
  err.status = 429;
  err.geminiErrorKind = "daily_quota";
  err.isRetryable = true;
  const res = bg.buildBatchErrorResponse(err);
  assert.strictEqual(res.success, false);
  assert.ok(res.error && res.error.includes("429"));
  assert.strictEqual(res.geminiErrorKind, "daily_quota");
  assert.strictEqual(res.isRetryable, false);
});

test("2. 日次上限は「翻訳結果が空です」に化けない", () => {
  const msg = content.rpcFailureUserMessage({
    success: false,
    message: "(429) Quota exceeded for metric GenerateRequestsPerDay",
    geminiErrorKind: "daily_quota",
    status: 429
  });
  assert.ok(!msg.includes("翻訳結果が空です"));
  assert.ok(msg.includes("429") || msg.includes("日次") || msg.includes("Quota"));
});

test("3. classifyError のみの応答でも message を表示する", () => {
  const msg = content.rpcFailureUserMessage({
    success: false,
    status: 503,
    isRetryable: true,
    message: "(503) Service Unavailable"
  });
  assert.strictEqual(msg, "(503) Service Unavailable");
});

test("4. 日次上限でも quotaRetryAt があればそれを先読み抑止に使う", () => {
  const retryAt = Date.now() + 90 * 1000;
  const items = [{ text: "Hi", cueId: "c1", speaker: null, multiSpeaker: false }];
  const session = content.createEpisodeSession("/ep/retry", "simple");
  const ms = content.batchFailureCooldownMs({
    geminiErrorKind: "daily_quota",
    quotaRetryAt: retryAt
  });
  assert.ok(ms >= 85 * 1000 && ms <= 95 * 1000);
  content.markBatchFailureCooldown(items, session, {
    geminiErrorKind: "daily_quota",
    quotaRetryAt: retryAt
  });
  assert.strictEqual(content.isBatchCooldownActive(items[0], "simple"), true);
});

test("5. 空 keyed 成功は保存せずクールダウン", () => {
  const session = content.createEpisodeSession("/ep/cd", "simple");
  let items = [{ text: "Hi", cueId: "c1", speaker: null, multiSpeaker: false }];
  items = content.ensureBatchRequestIds(items, session);
  const snap = content.buildBatchAcceptSnapshot(items, session);
  const res = content.acceptBatchTranslationResult(snap, items, session, {
    success: true,
    translationsKeyed: [],
    usedModel: snap.requestModel
  }, { source: "test" });
  assert.strictEqual(res.accepted, false);
  content.markBatchFailureCooldown(items, session, { geminiErrorKind: "empty_keyed_payload" });
  assert.strictEqual(content.isBatchCooldownActive(items[0], "simple"), true);
});

console.log(`\nResult: ${passed} passed`);
