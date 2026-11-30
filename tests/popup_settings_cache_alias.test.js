/**
 * popup.html / popup.js のキャッシュ整理 UI の静的チェック。
 *
 * - popup.html: cacheBaseAlias（標準/軽量）、cacheAliasAutoGc（視聴済みの話を自動整理する）
 * - popup.html: usagePct / saveFailuresCount / saveFailuresDetails が存在し、
 *   bucketCount・aliasGcRatio 入力は存在しない（UI 整理後）
 * - popup.js: cacheBaseAlias / cacheAliasAutoGc を読み書きし、aliasGcRatio は読み書きしない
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

test("1. popup.html に cacheBaseAlias ラジオ（標準/軽量）が存在する", () => {
  assert.ok(popupHtml.includes('name="cacheBaseAlias"'), "cacheBaseAlias ラジオが無い");
  assert.ok(popupHtml.includes('value="full"'), "full ラジオが無い");
  assert.ok(popupHtml.includes('value="slim"'), "slim ラジオが無い");
  assert.ok(popupHtml.includes("標準"), "「標準」ラベルが無い");
  assert.ok(popupHtml.includes("軽量"), "「軽量」ラベルが無い");
});

test("2. popup.html に cacheAliasAutoGc（視聴済みの話を自動整理する・既定 on）が存在する", () => {
  assert.ok(popupHtml.includes('id="cacheAliasAutoGc"'), "cacheAliasAutoGc チェックボックスが無い");
  assert.ok(popupHtml.includes("視聴済みの話を自動整理する"), "ラベルが無い");
  assert.ok(/id="cacheAliasAutoGc" checked/.test(popupHtml), "既定 on（checked）でない");
});

test("3. popup.html に aliasGcRatio 入力が存在しない（UI から除外）", () => {
  assert.ok(!popupHtml.includes('id="aliasGcRatio"'), "aliasGcRatio 入力が残っている");
});

test("4. popup.html に使用率・保存エラー表示が存在し、桶数は存在しない", () => {
  assert.ok(popupHtml.includes('id="usagePct"'), "usagePct 表示が無い");
  assert.ok(popupHtml.includes('id="saveFailuresCount"'), "saveFailuresCount 表示が無い");
  assert.ok(popupHtml.includes('id="saveFailuresDetails"'), "saveFailuresDetails が無い");
  assert.ok(popupHtml.includes("保存エラー"), "「保存エラー」ラベルが無い");
  assert.ok(popupHtml.includes("詳細を表示"), "「詳細を表示」が無い");
  assert.ok(!popupHtml.includes('id="bucketCount"'), "bucketCount 表示が残っている");
});

test("5. popup.js は cacheBaseAlias / cacheAliasAutoGc を読み込み、aliasGcRatio は読み込まない", () => {
  assert.ok(popupJs.includes('"cacheBaseAlias"'), "cacheBaseAlias の読み込みキーが無い");
  assert.ok(popupJs.includes('"cacheAliasAutoGc"'), "cacheAliasAutoGc の読み込みキーが無い");
  assert.ok(!popupJs.includes('"aliasGcRatio"'), "aliasGcRatio を読み込んでいる");
});

test("6. popup.js は保存時に cacheBaseAlias / cacheAliasAutoGc を書き込み、aliasGcRatio は書き込まない", () => {
  assert.ok(popupJs.includes("cacheBaseAlias: document.querySelector"), "保存時の cacheBaseAlias 書き込みが無い");
  assert.ok(
    popupJs.includes('cacheAliasAutoGc: document.getElementById("cacheAliasAutoGc").checked'),
    "保存時の cacheAliasAutoGc 書き込みが無い"
  );
  assert.ok(!/aliasGcRatio:\s*document\.getElementById/.test(popupJs), "保存時に aliasGcRatio を書き込んでいる");
});

test("7. popup.js に refreshCacheSummary / GET_CACHE_SUMMARY が存在する", () => {
  assert.ok(popupJs.includes("GET_CACHE_SUMMARY"), "GET_CACHE_SUMMARY メッセージが無い");
  assert.ok(/function refreshCacheSummary/.test(popupJs), "refreshCacheSummary 関数が無い");
});

test("8. saveFailures 0件時は details を非表示、1件以上で表示する分岐がある", () => {
  assert.ok(/fails\.length === 0/.test(popupJs), "0件分岐が無い");
  assert.ok(/detailsEl\.style\.display = "none"/.test(popupJs), "0件時の非表示処理が無い");
  assert.ok(/detailsEl\.style\.display = ""/.test(popupJs), "1件以上の表示処理が無い");
});

test("9. 詳細設定（<details>）内に先読みポーリングと文脈翻訳が移動している", () => {
  const start = popupHtml.indexOf("<details");
  const end = popupHtml.indexOf("</details>", start);
  assert.ok(start > 0 && end > start, "詳細設定の <details> が無い");
  const inside = popupHtml.slice(start, end);
  const outside = popupHtml.slice(0, start) + popupHtml.slice(end + "</details>".length);
  assert.ok(inside.includes('id="prefetch_poll_enabled"'), "ポーリングが詳細設定内に無い");
  assert.ok(inside.includes('id="context_translation_enabled"'), "文脈翻訳が詳細設定内に無い");
  assert.ok(!outside.includes('id="prefetch_poll_enabled"'), "ポーリングが基本UIに残っている");
  assert.ok(!outside.includes('id="context_translation_enabled"'), "文脈翻訳が基本UIに残っている");
});

test("10. 翻訳スタイルは基本UIに残っている（詳細設定の外）", () => {
  const start = popupHtml.indexOf("<details");
  const end = popupHtml.indexOf("</details>", start);
  const outside = popupHtml.slice(0, start) + popupHtml.slice(end + "</details>".length);
  assert.ok(outside.includes('id="style"'), "翻訳スタイルが基本UIから外れている");
});

test("11. 詳細設定は折りたたみ（<details>）で、既定の ON/OFF 値は不変", () => {
  const start = popupHtml.indexOf("<details");
  const end = popupHtml.indexOf("</details>", start);
  const inside = popupHtml.slice(start, end);
  assert.ok(inside.includes("<summary"), "summary が無い（折りたたみでない）");
  assert.ok(!/id="prefetch_poll_enabled" checked/.test(inside), "ポーリングの既定が ON に変わっている");
  assert.ok(!/id="context_translation_enabled" checked/.test(inside), "文脈翻訳の既定が ON に変わっている");
});

test("12. キャッシュ整理は詳細設定の直後（フォーム内）に配置されている", () => {
  const detailStart = popupHtml.indexOf("<details");
  const detailEnd = popupHtml.indexOf("</details>", detailStart);
  const cacheAt = popupHtml.indexOf(">キャッシュ整理</summary>");
  const formEnd = popupHtml.indexOf("</form>");
  assert.ok(detailEnd > 0, "詳細設定の閉じが見つからない");
  assert.ok(cacheAt > detailEnd, "キャッシュ整理が詳細設定の後に無い");
  assert.ok(cacheAt > 0 && cacheAt < formEnd, "キャッシュ整理がフォームの外にある");
});

console.log(`\n${passed} tests passed.`);