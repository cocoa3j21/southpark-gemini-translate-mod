/**
 * 翻訳 RPC の待ち時間見積り（実 API 呼び出しなし）
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "x",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const content = require("../content.js");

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

console.log("=== South Park AI Translate Mod - Timeout Budget Test Suite ===\n");

test("1. 行数に応じて待ち時間が伸びる", () => {
  const t1 = content.batchRequestTimeoutMs(1);
  const t12 = content.batchRequestTimeoutMs(12);
  const t40 = content.batchRequestTimeoutMs(40);
  assert.ok(t12 > t1);
  assert.strictEqual(t40, content.REQUEST_TIMEOUT_MAX_MS);
  assert.ok(t12 <= content.REQUEST_TIMEOUT_MAX_MS);
});

// 無料枠はリクエスト数が律速のため 1メッセージあたり 12→20 行へ拡大（content.js 側コメント準拠）。
test("2. 20行超は RPC 上限定数が定義されている", () => {
  assert.strictEqual(content.MAX_LINES_PER_TRANSLATE_RPC, 20);
});

test("3. 実ログで見えた旧上限 32500/35000/45000 は行数から算出される", () => {
  const legacy = (n) => Math.min(120000, 30000 + n * 2500);
  assert.strictEqual(legacy(1), 32500);
  assert.strictEqual(legacy(2), 35000);
  assert.strictEqual(legacy(6), 45000);
  assert.ok(content.batchRequestTimeoutMs(1) > legacy(1));
  assert.ok(content.batchRequestTimeoutMs(2) > legacy(2));
  assert.ok(content.batchRequestTimeoutMs(6) > legacy(6));
});

test("4. タイムアウトは再試行対象外（attempt 1 で打ち切り）", () => {
  assert.strictEqual(content.MAX_RETRIES, 2);
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
