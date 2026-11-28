/**
 * K2 契約版: validateKeyedPartial / alignItemsToKeyedTranslationsPartial の
 * missing_id / unknown_id / duplicate_id / invalid_payload 分岐を固定する。
 * 既存 validateKeyedTranslations（strict・全件必須）の挙動が不変であることも併せて検証する。
 */
const assert = require("assert");
const contract = require("../batch_response_contract.js");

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

console.log("=== contract missing_id matrix (K2) ===\n");

test("1. Partial 正常: 全件揃うと ok / missingIds 空", () => {
  const r = contract.validateKeyedPartial(["r1", "r2"], [
    { id: "r1", text: "訳A" },
    { requestId: "r2", text: "訳B" }
  ]);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.missingIds, []);
  assert.strictEqual(r.byId.get("r1"), "訳A");
  assert.strictEqual(r.byId.get("r2"), "訳B");
});

test("2. Partial 部分欠落: 届いた行は受理し missingIds に列挙", () => {
  const r = contract.validateKeyedPartial(["r1", "r2", "r3"], [{ id: "r1", text: "訳A" }]);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.missingIds, ["r2", "r3"]);
});

test("3. Partial 全欠落(空配列) → missing_id", () => {
  const r = contract.validateKeyedPartial(["r1"], []);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_id");
});

test("4. Partial 全行が無効(text空白) → missing_id", () => {
  const r = contract.validateKeyedPartial(["r1", "r2"], [
    { id: "r1", text: "   " },
    { id: "r2", text: "" }
  ]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_id");
});

test("5. Partial unknown_id は拒否（欠落より厳しい）", () => {
  const r = contract.validateKeyedPartial(["r1"], [{ id: "zz", text: "訳" }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "unknown_id");
});

test("6. Partial duplicate_id は拒否", () => {
  const r = contract.validateKeyedPartial(["r1", "r2"], [
    { id: "r1", text: "A" },
    { requestId: "r1", text: "B" }
  ]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "duplicate_id");
});

test("7. Partial invalid_payload（null / 数値）", () => {
  assert.strictEqual(contract.validateKeyedPartial(["r1"], null).reason, "invalid_payload");
  assert.strictEqual(contract.validateKeyedPartial(["r1"], 42).reason, "invalid_payload");
});

test("8. Partial は expected 空を拒否（strict との非対称を固定）", () => {
  const r = contract.validateKeyedPartial([], [{ id: "r1", text: "A" }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_id");
});

test("9. Partial は object 形式 keyed も受理", () => {
  const r = contract.validateKeyedPartial(["r1", "r2"], { r1: "訳A", r2: "訳B" });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.missingIds, []);
});

test("10. strict 不変: 部分欠落は missing_id で全体拒否", () => {
  const r = contract.validateKeyedTranslations(["r1", "r2"], [{ id: "r1", text: "A" }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_id");
});

test("11. strict 不変: expected 空は ok（Partial とは逆）", () => {
  const r = contract.validateKeyedTranslations([], [{ id: "r1", text: "A" }]);
  assert.strictEqual(r.ok, true);
});

test("12. strict 不変: unknown_id / duplicate_id / 正常", () => {
  assert.strictEqual(contract.validateKeyedTranslations(["r1"], [{ id: "r1", text: "A" }, { id: "zz", text: "B" }]).reason, "unknown_id");
  assert.strictEqual(contract.validateKeyedTranslations(["r1", "r2"], [{ id: "r1", text: "A" }, { id: "r1", text: "B" }]).reason, "duplicate_id");
  const ok = contract.validateKeyedTranslations(["r1", "r2"], [{ id: "r1", text: "A" }, { id: "r2", text: "B" }]);
  assert.strictEqual(ok.ok, true);
});

test("13. alignPartial: missingIndexes と partial フラグ", () => {
  const items = [{ requestId: "r1" }, { requestId: "r2" }, { requestId: "r3" }];
  const r = contract.alignItemsToKeyedTranslationsPartial(items, {
    translationsKeyed: [{ requestId: "r1", text: "訳A" }, { requestId: "r3", text: "訳C" }]
  });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.translations, ["訳A", null, "訳C"]);
  assert.deepStrictEqual(r.missingIndexes, [1]);
  assert.strictEqual(r.partial, true);
});

test("14. alignPartial: 全件揃うと partial=false / missingIndexes 空", () => {
  const items = [{ requestId: "r1" }, { requestId: "r2" }];
  const r = contract.alignItemsToKeyedTranslationsPartial(items, {
    translationsKeyed: [{ requestId: "r1", text: "A" }, { requestId: "r2", text: "B" }]
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.partial, false);
  assert.deepStrictEqual(r.missingIndexes, []);
});

test("15. alignPartial: 全欠落は missing_id（content 側 detailReason の源）", () => {
  const items = [{ requestId: "r1" }];
  const r = contract.alignItemsToKeyedTranslationsPartial(items, { translationsKeyed: [] });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_id");
});

test("16. alignPartial: requestId 欠落アイテムは missing_request_id", () => {
  const items = [{ requestId: "r1" }, { text: "B" }];
  const r = contract.alignItemsToKeyedTranslationsPartial(items, {
    translationsKeyed: [{ requestId: "r1", text: "A" }]
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, "missing_request_id");
});

test("17. alignStrict 不変: 部分欠落は ok=false / 正常は translations 全件", () => {
  const items = [{ requestId: "r1" }, { requestId: "r2" }];
  const bad = contract.alignItemsToKeyedTranslations(items, { translationsKeyed: [{ requestId: "r1", text: "A" }] });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.reason, "missing_id");
  const good = contract.alignItemsToKeyedTranslations(items, {
    translationsKeyed: [{ requestId: "r1", text: "A" }, { requestId: "r2", text: "B" }]
  });
  assert.strictEqual(good.ok, true);
  assert.deepStrictEqual(good.translations, ["A", "B"]);
});

console.log(`\n${passed} tests passed.`);
