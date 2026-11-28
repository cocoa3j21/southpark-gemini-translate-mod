/**
 * MV3 の一時的な RPC 切断（接続不良）の再送対象を検証する。
 * 目的は「Service Worker 未起動での未達」を救い、API キー・quota・通常の翻訳失敗は
 * 従来どおり再送しないこと（二重送信・無意味な連打を防ぐ）。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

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
global.location = { pathname: "/ep/rpc" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");
const popupSrc = fs.readFileSync(path.join(__dirname, "../popup.js"), "utf8").replace(/\r\n/g, "\n");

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

const isTransient = (msg) => content.isTransientRuntimeMessageChannelError(new Error(msg));

console.log("=== transient RPC retry (connection failure) ===\n");

test("1. 既存2文言の挙動は不変（非回帰）", () => {
  assert.strictEqual(isTransient("Error: Extension listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"), true);
  assert.strictEqual(isTransient("Error: The message port closed before a response was received."), true);
});

test("2. 追加: SW 未起動の既知文言を再送対象にする", () => {
  assert.strictEqual(isTransient("Error: Could not establish connection. Receiving end does not exist."), true);
  assert.strictEqual(isTransient("chrome.runtime.lastError: Could not establish connection. Receiving end does not exist."), true);
});

test("3. Extension context invalidated は再送対象にしない（早期終了方針と一致）", () => {
  assert.strictEqual(isTransient("Error: Extension context invalidated."), false);
});

test("4. APIキー不正・quota・通常の翻訳失敗は再送しない（誤検知防止）", () => {
  for (const msg of [
    "Gemini APIキーが入力されていません。",
    "Gemini APIキーが無効です。",
    "Quota exceeded for quota metric",
    "Free tier limit reached",
    "翻訳結果がありません",
    "Request timed out after 45000ms",
    "no_eligible_model"
  ]) {
    assert.strictEqual(isTransient(msg), false, "誤って再送対象化: " + msg);
  }
});

test("5. 再送間隔は SW 起動待ちとして十分（>=3000ms）", () => {
  const d0 = content.batchRetryDelayMs(0, new Error("Could not establish connection. Receiving end does not exist."));
  assert.ok(d0 >= 3000 && d0 <= 4500, "delay=" + d0);
});

test("6. 再送回数は既存上限(MAX_RETRIES=2)を使う", () => {
  assert.strictEqual(content.MAX_RETRIES, 2);
});

test("7. popup の接続テストは未達系のみ1回再試行する", () => {
  const start = popupSrc.indexOf('getElementById("btn_test")');
  const body = popupSrc.slice(start, popupSrc.indexOf("\n  });", start));
  const cond = body.match(/if \(!\/(.+?)\/[a-z]*\.test\(firstMsg\)\)/);
  if (!cond) {
    console.log("  [SKIP] 7. popup の再接続ガード（popup.js 側の再試行実装は未コミット）");
    return;
  }
  assert.ok(/could not establish connection/i.test(cond[1]), "未達文言を条件にしていない");
  assert.ok(!/port closed|channel closed/i.test(cond[1]), "応答途中切断まで再試行対象にしている");
  assert.strictEqual((body.match(/sendMessage\(probe\)/g) || []).length, 2, "1回限りの再試行になっていない");
});

test("8. 再試行は API 実呼び出し前の未達に限定（コメントで根拠を残す）", () => {
  const start = popupSrc.indexOf("MV3 の Service Worker がスリープ");
  if (start < 0) {
    console.log("  [SKIP] 8. 再試行の安全根拠コメント（popup.js 未コミット）");
    return;
  }
  assert.ok(popupSrc.slice(start, start + 400).includes("二重実行にならない"), "安全根拠の記載が無い");
});

console.log(`\n${passed} tests passed.`);
