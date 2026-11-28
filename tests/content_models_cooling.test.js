/**
 * models_cooling（全候補が一時除外中）の待機時間と表示を検証する。
 * 実装の意図: halt は掛けず、background が返した retryAfterMs 分だけ再送を控える。
 * 「約300秒後に再試行」表示と実挙動（再送予定がある）が食い違わないことを固定する。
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
global.location = { pathname: "/ep/cool" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");
const contentSrc = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8").replace(/\r\n/g, "\n");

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

const DEFAULT_MS = 45 * 1000;

console.log("=== models_cooling wait & display ===\n");

test("1. models_cooling は retryAfterMs をそのまま待機長にする", () => {
  assert.strictEqual(content.batchFailureCooldownMs({ geminiErrorKind: "models_cooling", retryAfterMs: 300000 }), 300000);
  assert.strictEqual(content.batchFailureCooldownMs({ geminiErrorKind: "models_cooling", retryAfterMs: 12000 }), 12000);
});

test("2. retryAfterMs が無い cooling は既定45秒に落ちる", () => {
  assert.strictEqual(content.batchFailureCooldownMs({ geminiErrorKind: "models_cooling" }), DEFAULT_MS);
});

test("3. cooling が他待機より優先される（halt を掛けずに除外解除だけ待つ）", () => {
  const now = Date.now();
  const ms = content.batchFailureCooldownMs({
    geminiErrorKind: "models_cooling",
    retryAfterMs: 300000,
    geminiSendPauseUntil: now + 10000,
    quotaRetryAt: now + 20000
  });
  assert.strictEqual(ms, 300000);
});

test("4. cooling 以外は sendPause / quota / retryAfter の順で扱う（既存挙動不変）", () => {
  const now = Date.now();
  const byPause = content.batchFailureCooldownMs({ geminiSendPauseUntil: now + 20000 });
  assert.ok(byPause > 15000 && byPause <= 20000, "pause=" + byPause);
  const byQuota = content.batchFailureCooldownMs({ quotaRetryAt: now + 30000 });
  assert.ok(byQuota > 25000 && byQuota <= 30000, "quota=" + byQuota);
  assert.strictEqual(content.batchFailureCooldownMs({ retryAfterMs: 9000 }), 9000);
  assert.strictEqual(content.batchFailureCooldownMs({}), DEFAULT_MS);
});

test("5. cooling は即時再試行しない方針を維持（isRetryable から除外）", () => {
  assert.ok(contentSrc.includes('const isModelsCooling = err.geminiErrorKind === "models_cooling";'));
  assert.ok(contentSrc.includes("!isModelsCooling &&"), "再試行除外が外れている");
});

test("6. 失敗時に応答の retryAfterMs を err へ引き継ぐ", () => {
  assert.ok(contentSrc.includes("err.retryAfterMs = response.retryAfterMs;"), "err へ反映していない");
});

test("7. 待機中は「永続失敗」ではなく一時除外として表示する", () => {
  assert.ok(contentSrc.includes("Models cooling: resending in about"), "console 分岐が無い");
  assert.ok(contentSrc.includes("モデル一時除外中: 約"), "バッジ分岐が無い");
  const elseBlock = contentSrc.slice(
    contentSrc.indexOf("} else {\n        const attemptCap = batchMaxRetriesForError(err);"),
    contentSrc.indexOf("モデル一時除外中: 約")
  );
  assert.ok(elseBlock.includes("if (isModelsCooling) {"), "cooling 分岐が無い");
});

test("8. 非 cooling のエラー文言は不変（既存表示テストとの両立）", () => {
  assert.ok(contentSrc.includes("`翻訳エラー: ${err.message}`"));
  assert.ok(contentSrc.includes("Translation failed permanently (attempt"));
});

test("9. cooling 時は cue 解放前に冷却を設定する（2908 経路）", () => {
  const idxCooldown = contentSrc.indexOf("markBatchFailureCooldown(items, session, response || {})");
  const idxRelease = contentSrc.indexOf("releaseInflightItems(items, session);", idxCooldown);
  assert.ok(idxCooldown > 0 && idxRelease > idxCooldown, "冷却→解放の順ではない");
});

test("10. cooling の retryAfterMs が送信一時停止ゲートを閉じる（他 cue の無駄撃ち防止）", () => {
  content._resetState();
  content._setState({ userSettings: { engine: "gemini", gemini_key: "k", style: "simple", context_translation_enabled: false } });
  assert.strictEqual(content.needsGeminiSendPaceWait(), false, "開始時は一時停止なし");
  content.noteGeminiSendPauseFromResponse({ geminiErrorKind: "models_cooling", retryAfterMs: 300000 });
  assert.strictEqual(content.needsGeminiSendPaceWait(), true, "cooling で一時停止が掛からない");
});

test("11. cooling 以外の retryAfterMs は一時停止を変えない（range limit 側は既存経路）", () => {
  content._resetState();
  content._setState({ userSettings: { engine: "gemini", gemini_key: "k", style: "simple", context_translation_enabled: false } });
  content.noteGeminiSendPauseFromResponse({ retryAfterMs: 30000 });
  assert.strictEqual(content.needsGeminiSendPaceWait(), false, "cooling 以外が一時停止を掛けた");
});

test("12. 一時停止ゲートは gemini 限定（DeepL を巻き込まない）", () => {
  content._resetState();
  content._setState({ userSettings: { engine: "deepl", deepl_auth: "d", deepl_type: "free", style: "simple", context_translation_enabled: false } });
  content.noteGeminiSendPauseFromResponse({ geminiErrorKind: "models_cooling", retryAfterMs: 300000 });
  assert.strictEqual(content.needsGeminiSendPaceWait(), false, "deepl でゲートが閉じた");
  content._resetState(); // 復帰タイマー（300秒）を残さない
});

console.log(`\n${passed} tests passed.`);
