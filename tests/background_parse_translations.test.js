/**
 * Gemini 翻訳 JSON 配列の解析（モデル応答の改行・件数不一致）
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} }
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} }
  }
};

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

console.log("=== Background Parse Translations ===\n");

const userLikePayload = `[ "- ええ、でもサウスパーク小学校には無理よ。\\n牛肉の価格高騰なんて。", "だから、クイなのよ。", "- クイって何？\\n- 串刺しのモルモットよ。", "- うわっ！" ]`;

test("1. 1行JSON配列（文字列内 \\n）をそのままパース", () => {
  const out = bg.parseGeminiTranslationArray(userLikePayload, 4);
  assert.strictEqual(out.length, 4);
  assert.ok(out[0].includes("サウスパーク小学校"));
  assert.ok(out[2].includes("串刺し"));
});

test("2. 件数不一致は line-split に落とさず再試行可能", () => {
  try {
    bg.parseGeminiTranslationArray(userLikePayload, 5);
    assert.fail("expected throw");
  } catch (e) {
    assert.ok(e.message.includes("翻訳件数不一致"));
    assert.strictEqual(e.isRetryable, true);
    assert.strictEqual(bg.classifyError(e).isRetryable, true);
  }
});

test("3. 前後に説明文があっても配列部分を抽出", () => {
  const wrapped = `Here is JSON:\n${userLikePayload}\nDone.`;
  const out = bg.parseGeminiTranslationArray(wrapped, 4);
  assert.strictEqual(out.length, 4);
});

test("4. 整形済み複数行JSON", () => {
  const pretty = `[
  "- Line one",
  "- Line two"
]`;
  const out = bg.parseGeminiTranslationArray(pretty, 2);
  assert.deepStrictEqual(out, ["- Line one", "- Line two"]);
});

test("5. 閉じ括弧欠落時は文字列要素抽出で復旧", () => {
  const broken = `[ "first line", "second line", "third"`;
  const out = bg.parseGeminiTranslationArray(broken, 3);
  assert.deepStrictEqual(out, ["first line", "second line", "third"]);
});

test("6. keyed 応答は requestId 照合で受理", () => {
  const raw = JSON.stringify([
    { requestId: "r2", text: "二行目" },
    { requestId: "r1", text: "一行目" }
  ]);
  const out = bg.parseGeminiKeyedTranslationResponse(raw, ["r1", "r2"]);
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.rows.length, 2);
  const byId = new Map(out.rows.map((r) => [r.id, r.text]));
  assert.strictEqual(byId.get("r1"), "一行目");
  assert.strictEqual(byId.get("r2"), "二行目");
});

test("7. keyed：件数不一致は受理しない", () => {
  const raw = JSON.stringify([{ requestId: "r1", text: "only" }]);
  const out = bg.parseGeminiKeyedTranslationResponse(raw, ["r1", "r2"]);
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.reason, "missing_id");
});

test("8. keyed：旧 string[] は legacy 拒否", () => {
  const raw = '["a","b"]';
  const out = bg.parseGeminiKeyedTranslationResponse(raw, ["r1", "r2"]);
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.reason, "legacy_string_array");
});

test("9. keyed：requestId 欠落は invalid_row で診断", () => {
  const raw = JSON.stringify([{ text: "訳のみ" }]);
  const out = bg.parseGeminiKeyedTranslationResponse(raw, ["r1"]);
  assert.strictEqual(out.reason, "invalid_row");
  assert.strictEqual(out.rowIssue.issue, "missing_request_id");
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
