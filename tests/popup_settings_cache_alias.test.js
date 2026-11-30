/**
 * popup.js のキャッシュ整理（E2・自動整理）UI 設定キーの静的チェック。
 *
 * - popup.html に cacheBaseAlias / cacheAliasAutoGc / aliasGcRatio の入力要素が存在すること
 * - popup.js に cacheBaseAlias / cacheAliasAutoGc / aliasGcRatio の保存・読み込み処理が存在すること
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8").replace(/\r\n/g, "\n");
const popupJs = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8").replace(/\r\n/g, "\n");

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

console.log("=== popup: cache settings UI ===\n");

test("1. popup.html に cacheBaseAlias ラジオが存在する", () => {
  assert.ok(popupHtml.includes('name="cacheBaseAlias"'), "cacheBaseAlias ラジオが無い");
  assert.ok(popupHtml.includes('value="full"'), "full ラジオが無い");
  assert.ok(popupHtml.includes('value="slim"'), "slim ラジオが無い");
});

test("2. popup.html に cacheAliasAutoGc チェックボックスが存在する", () => {
  assert.ok(popupHtml.includes('id="cacheAliasAutoGc"'), "cacheAliasAutoGc チェックボックスが無い");
});

test("3. popup.html に aliasGcRatio 数値入力が存在する", () => {
  assert.ok(popupHtml.includes('id="aliasGcRatio"'), "aliasGcRatio 入力が無い");
});

test("4. popup.html に使用率・桶数・saveFailures 表示が存在する", () => {
  assert.ok(popupHtml.includes('id="usagePct"'), "usagePct 表示が無い");
  assert.ok(popupHtml.includes('id="bucketCount"'), "bucketCount 表示が無い");
  assert.ok(popupHtml.includes('id="saveFailuresCount"'), "saveFailuresCount 表示が無い");
});

test("5. popup.js に cacheBaseAlias / cacheAliasAutoGc / aliasGcRatio の保存キー読み込みが存在する", () => {
  assert.ok(popupJs.includes('"cacheBaseAlias"'), "cacheBaseAlias の読み込みキーが無い");
  assert.ok(popupJs.includes('"cacheAliasAutoGc"'), "cacheAliasAutoGc の読み込みキーが無い");
  assert.ok(popupJs.includes('"aliasGcRatio"'), "aliasGcRatio の読み込みキーが無い");
});

test("6. popup.js に保存時の cacheBaseAlias / cacheAliasAutoGc / aliasGcRatio 書き込みが存在する", () => {
  assert.ok(popupJs.includes('cacheBaseAlias: document.querySelector'), "保存時の cacheBaseAlias 書き込みが無い");
  assert.ok(popupJs.includes('cacheAliasAutoGc: document.getElementById("cacheAliasAutoGc").checked'), "保存時の cacheAliasAutoGc 書き込みが無い");
  assert.ok(popupJs.includes('aliasGcRatio:'), "保存時の aliasGcRatio 書き込みが無い");
});

test("7. popup.js に refreshCacheSummary / GET_CACHE_SUMMARY が存在する", () => {
  assert.ok(popupJs.includes("GET_CACHE_SUMMARY"), "GET_CACHE_SUMMARY メッセージが無い");
  assert.ok(/function refreshCacheSummary/.test(popupJs), "refreshCacheSummary 関数が無い");
});

console.log(`\n${passed} tests passed.`);
