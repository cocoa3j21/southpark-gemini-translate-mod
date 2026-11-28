/**
 * エンジン選択と APIキー前提条件の分離を検証する。
 * 目的: DeepL キー未入力が Gemini を巻き添えにしないこと（逆も同様）。
 * popup.js は DOM 依存のため静的解析、content 側は実測で確認する（既存の様式に合わせる）。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const popupSrc = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8");
const contentSrc = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8").replace(/\r\n/g, "\n");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false } }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/key" };
global.getComputedStyle = () => ({ position: "relative" });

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

/** 保存ハンドラ本文だけを取り出す（btn_test の分岐と混同しないため） */
function saveHandlerBody() {
  const start = popupSrc.indexOf('getElementById("btn_save")');
  assert.ok(start > 0, "保存ハンドラが見つからない");
  const end = popupSrc.indexOf("\n  });", start);
  assert.ok(end > start, "保存ハンドラの終端が見つからない");
  return popupSrc.slice(start, end);
}

console.log("=== popup engine / api-key isolation ===\n");

test("1. エンジン別キー解決のヘルパが存在する", () => {
  assert.ok(/function resolveKeyInputsForEngine\(engine, deeplRaw\)/.test(popupSrc));
  assert.ok(popupSrc.includes('if (engine !== "deepl" && !deeplRaw) return { ok: true, deeplAuth: "" };'));
});

test("2. 保存ハンドラは DeepL 検証を無条件に呼ばない（交差バグの再発防止）", () => {
  const body = saveHandlerBody();
  assert.ok(!body.includes("normalizeDeepLKeyFromForm()"), "無条件の DeepL 検証が残っている");
  assert.ok(/resolveKeyInputsForEngine\(engine,\s*deeplRaw\)/.test(body), "エンジン別解決を呼んでいない");
});

test("3. 検証は「DeepL 選択時」または「DeepL 欄に入力がある時」だけ走る", () => {
  const start = popupSrc.indexOf("function resolveKeyInputsForEngine");
  assert.ok(start > 0, "ヘルパが見つからない");
  const fn = popupSrc.slice(start, popupSrc.indexOf("\n  }", start));
  assert.ok(fn.includes('engine !== "deepl" && !deeplRaw'), "素通し条件が壊れている");
  assert.ok(fn.includes('return { ok: true, deeplAuth: "" };'), "素通し時の deeplAuth が無い");
  assert.ok(fn.includes("norm.key"), "検証通過時に正規化キーを返していない");
});

test("4. 交差の起点: 空の DeepL キーは deepl_client では ok:false（旧実装だと Gemini も保存不可だった）", () => {
  const deepl = require("../deepl_client.js");
  const empty = deepl.normalizeDeepLAuthKeyInput("");
  assert.strictEqual(empty.ok, false);
  assert.ok(typeof empty.error === "string" && empty.error.length > 0);
});

test("5. 接続テストは従来どおりエンジン別キー", () => {
  const start = popupSrc.indexOf('getElementById("btn_test")');
  assert.ok(start > 0, "テストハンドラが見つからない");
  const body = popupSrc.slice(start, popupSrc.indexOf("\n  });", start));
  assert.ok(body.includes('if (engine === "gemini")'), "エンジン分岐が無い");
  assert.ok(body.includes('document.getElementById("gemini_key").value.trim()'));
});

test("6. content 側のキー選択はエンジン別で不変（実測）", () => {
  const content = require("../content.js");
  const run = (settings) => {
    content._resetState();
    content._setState({ userSettings: Object.assign({ style: "simple", context_translation_enabled: false }, settings) });
    const session = content.switchEpisodeSession("/ep/key", "simple");
    content._setState({ currentSession: session, isCacheLoaded: true });
    return content.buildTranslateBatchMessage([{ text: "Hello", cueId: "c1", speaker: null, multiSpeaker: false, start: 0, end: 1 }], session);
  };
  const geminiOnly = run({ engine: "gemini", gemini_key: "G", deepl_auth: "" });
  assert.strictEqual(geminiOnly.apiKey, "G", "Gemini キーが渡っていない");
  assert.strictEqual(geminiOnly.modelName, "gemini-flash-lite-latest", "デフォルトは Lite allowlist の先頭");
  assert.ok(require("../gemini_model_selector.js").isLiteCandidateId(geminiOnly.modelName), "デフォルトモデルは Lite であること");

  const deeplOnly = run({ engine: "deepl", gemini_key: "", deepl_auth: "D", deepl_type: "free" });
  assert.strictEqual(deeplOnly.apiKey, "D", "DeepL キーが渡っていない");
  assert.strictEqual(deeplOnly.modelName, "deepl-free");

  const deeplPro = run({ engine: "deepl", gemini_key: "", deepl_auth: "D", deepl_type: "pro" });
  assert.strictEqual(deeplPro.modelName, "deepl-pro");
});

test("7. halt 判定は gemini 限定のまま（DeepL が巻き込まれない）", () => {
  assert.ok(contentSrc.includes('return userSettings.engine === "gemini" && userSettings.gemini_halt_active === true;'));
  assert.ok(bgSrc.includes('request.engine === "gemini" &&'), "TRANSLATE_BATCH の halt ゲートにエンジン判定が無い");
});

test("8. deepl-free / deepl-pro は DeepL キーで決まり gemini-* と混同しない", () => {
  const cache = require("../translation_revision.js");
  assert.strictEqual(cache.modelTokenForCache({ engine: "deepl", deepl_type: "free" }), "deepl-free");
  assert.strictEqual(cache.modelTokenForCache({ engine: "deepl", deepl_type: "pro" }), "deepl-pro");
  assert.strictEqual(cache.modelTokenForCache({ engine: "gemini", gemini_active_model: "gemini-flash-latest" }), "gemini-flash-latest");
});

console.log(`\n${passed} tests passed.`);
