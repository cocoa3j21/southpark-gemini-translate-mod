/**
 * manifest / 起動スクリプトのロード整合テスト（拡張破損の再発防止）。
 * Node テストは content.js 側の require() フォールバックが効くため manifest が壊れていても
 * 全 PASS してしまう。実ロード経路（content_scripts.js / background importScripts）を
 * 静的解析で検証し、参照欠落・順序逆転・ファイル不在を機械的に検知する。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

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

const manifest = JSON.parse(read("manifest.json"));
const contentSrc = read("content.js");
const backgroundSrc = read("background.js");

function requiredModules(src) {
  const out = new Set();
  const re = /require\(["']\.\/([A-Za-z0-9_.-]+\.js)["']\)/g;
  let m;
  while ((m = re.exec(src))) out.add(m[1]);
  return [...out];
}

function importScriptsOf(src) {
  const out = new Set();
  const re = /importScripts\(\s*["']([A-Za-z0-9_./-]+\.js)["']\s*\)/g;
  let m;
  while ((m = re.exec(src))) out.add(m[1]);
  return [...out];
}

const cs = manifest.content_scripts && manifest.content_scripts[0];

console.log("=== manifest loading integrity ===\n");

test("1. manifest.json は MV3 で version 形式が正しい", () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
});

test("2. content_scripts.js が 11本以上（content.js 単独化による破損を検知）", () => {
  assert.ok(cs && Array.isArray(cs.js), "content_scripts[0].js が必要");
  assert.ok(cs.js.length >= 11, `js 本数=${cs.js.length} は 11 未満`);
  assert.ok(cs.js.includes("content.js"), "content.js が収録されていない");
});

test("3. content.js が require する全モジュールが manifest に載る", () => {
  const missing = requiredModules(contentSrc).filter((m) => !cs.js.includes(m));
  assert.deepStrictEqual(missing, [], "manifest 欠落: " + missing.join(","));
});

test("4. content.js は content_scripts.js の最後（依存が先にロードされる）", () => {
  assert.strictEqual(cs.js[cs.js.length - 1], "content.js");
});

test("5. manifest が参照する全ファイルが実在（js/css/background/icons）", () => {
  const listed = [...cs.js, ...(cs.css || [])];
  for (const rel of listed) assert.ok(fs.existsSync(path.join(ROOT, rel)), "ファイル不在: " + rel);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)), "service_worker 不在");
  for (const size of Object.keys(manifest.icons || {})) {
    assert.ok(fs.existsSync(path.join(ROOT, manifest.icons[size])), "icon 不在: " + manifest.icons[size]);
  }
  for (const size of Object.keys((manifest.action && manifest.action.default_icon) || {})) {
    assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_icon[size])), "action icon 不在");
  }
});

test("6. background の importScripts 先がすべて実在（SW 起動失敗を検知）", () => {
  const list = importScriptsOf(backgroundSrc);
  assert.ok(list.length >= 8, "importScripts が検出できません（記載形式の変更？）");
  for (const rel of list) assert.ok(fs.existsSync(path.join(ROOT, rel)), "importScripts 先不在: " + rel);
});

test("7. ロード順序: glossary < vocal_stage_display < content.js", () => {
  const g = cs.js.indexOf("character_name_glossary.js");
  const v = cs.js.indexOf("vocal_stage_display.js");
  const c = cs.js.indexOf("content.js");
  assert.ok(g >= 0 && v >= 0 && c >= 0, "必須モジュールが未収録");
  assert.ok(g < v, "character_name_glossary.js が vocal_stage_display.js より後");
  assert.ok(v < c, "vocal_stage_display.js が content.js より後");
});

test("8. content.js のバージョン表記が manifest.version と一致", () => {
  const m = contentSrc.match(/Content Script v(\d+\.\d+\.\d+)/);
  assert.ok(m, "content.js 内のバージョン表記が見つからない");
  assert.strictEqual(m[1], manifest.version);
});

test("9. permissions に storage がある（設定・キャッシュの前提）", () => {
  assert.ok(Array.isArray(manifest.permissions) && manifest.permissions.includes("storage"));
});

test("10. K1/K2 契約の公開シンボルが contract に揃っている", () => {
  const contract = require("../batch_response_contract.js");
  const keys = ["validateKeyedTranslations", "alignItemsToKeyedTranslations",
    "validateKeyedPartial", "alignItemsToKeyedTranslationsPartial"];
  for (const key of keys) assert.strictEqual(typeof contract[key], "function", key + " が無い");
});

console.log(`\n${passed} tests passed.`);
