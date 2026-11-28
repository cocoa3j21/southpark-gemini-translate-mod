/**
 * 送信一時停止（models_cooling 由来など）が長いとき、await で待たずに待避する挙動を検証する。
 * activeBatchCount（既定1）を占有したままキュー全体を止めるのを避け、
 * cue を冷却して解放し、復帰タイマー（120秒刻み）で再評価する設計。
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

let sendCount = 0;
global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => {
      sendCount++;
      return Promise.resolve({ success: true, translationsKeyed: [] });
    }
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
global.location = { pathname: "/ep/pause" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");
const contentSrc = fs.readFileSync(path.join(__dirname, "../content.js"), "utf8").replace(/\r\n/g, "\n");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

/** 一時停止長 ms で executeBatchWithRetry を回し、送信回数を返す */
async function runWithPause(pauseMs) {
  content._resetState();
  content._setState({
    userSettings: { engine: "gemini", gemini_key: "k", style: "simple", context_translation_enabled: false }
  });
  const session = content.switchEpisodeSession("/ep/pause", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true });
  sendCount = 0;
  content.noteGeminiSendPauseFromResponse({ geminiErrorKind: "models_cooling", retryAfterMs: pauseMs });
  const item = { text: "A", cueId: "a", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  await content.executeBatchWithRetry([item], session, 0);
  return { sends: sendCount, item, session };
}

async function runAllTests() {
  console.log("=== pacing yield (long pause must not block the queue) ===\n");

  await test("1. 待機上限の定数が定義されている", async () => {
  assert.ok(/const PACING_AWAIT_MAX_MS = 20 \* 1000;/.test(contentSrc));
});

await test("2. 長時間の停止は await せず待避する分岐がある", async () => {
  assert.ok(contentSrc.includes("if (pauseRemainMs > PACING_AWAIT_MAX_MS) {"));
  const idx = contentSrc.indexOf("if (pauseRemainMs > PACING_AWAIT_MAX_MS) {");
  const block = contentSrc.slice(idx, contentSrc.indexOf("await awaitGeminiSendPaceGates();", idx));
  assert.ok(block.includes("markBatchFailureCooldown(items, session, {"), "cue 冷却をしていない");
  assert.ok(block.includes("scheduleGeminiPaceResume();"), "復帰予約をしていない");
  assert.ok(block.includes("releaseInflightItems(items, session);"), "inFlight を解放していない");
});

await test("3. 停止が300秒なら送信せず待避する（キュー占有の回避）", async () => {
  const r = await runWithPause(300000);
  assert.strictEqual(r.sends, 0, "長時間停止中に送信した: " + r.sends);
});

await test("4. 待避した cue は冷却され、次回スキャンの候補から外れる", async () => {
  const r = await runWithPause(300000);
  assert.strictEqual(content.isBatchCooldownActive(r.item, "simple"), true, "冷却されていない");
  content._resetState();
});

await test("5. 短い停止（<=20秒）は従来どおり待機して送信する", async () => {
  const r = await runWithPause(1500);
  assert.strictEqual(r.sends, 1, "短時間停止で送信しなかった: " + r.sends);
  content._resetState();
});

await test("6. 停止がない場合は即送信（既存経路の不変）", async () => {
  const r = await runWithPause(0);
  assert.strictEqual(r.sends, 1, "停止なしで送信しない: " + r.sends);
  content._resetState();
});

await test("7. 復帰タイマーは120秒刻みで自己再開する（待避後の行き止まり防止）", async () => {
  assert.ok(contentSrc.includes("Math.min(remain + 50, 120000)"), "復帰タイマーの刻みが変わった");
  assert.ok(contentSrc.includes("processBatchQueue();"), "復帰時にキューを流す処理が無い");
});

await test("8. 一時停止ゲートは gemini 限定のまま（DeepL を待避させない）", async () => {
  content._resetState();
  content._setState({
    userSettings: { engine: "deepl", deepl_auth: "d", deepl_type: "free", style: "simple", context_translation_enabled: false }
  });
  const session = content.switchEpisodeSession("/ep/pause", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true });
  sendCount = 0;
  content.noteGeminiSendPauseFromResponse({ geminiErrorKind: "models_cooling", retryAfterMs: 300000 });
  await content.executeBatchWithRetry([{ text: "A", cueId: "a", speaker: null, multiSpeaker: false, start: 0, end: 1 }], session, 0);
  assert.strictEqual(sendCount, 1, "deepl が待避した: " + sendCount);
  content._resetState();
});

  console.log(`\n${passed} tests passed.`);
}

runAllTests();
