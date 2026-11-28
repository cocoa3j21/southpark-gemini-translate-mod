/**
 * ECI: Extension context invalidated を再試行対象外＋早期終了する検証（再作成テスト）。
 * 外部から観測できる「sendMessage 呼び出し回数（再試行0）」「pendingBatchQueue 停止」「inFlightTexts 解放」で担保する。
 */
const assert = require("assert");

let sendCount = 0;
let sendError = null;

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage(msg) {
      sendCount++;
      if (sendError) {
        return Promise.resolve({ success: false, error: sendError, errorKind: "extension_context", isRetryable: true });
      }
      const texts = (msg && msg.texts) || [];
      const lineMeta = (msg && msg.lineMeta) || [];
      return Promise.resolve({
        success: true,
        translationsKeyed: texts.map((t, i) => ({
          requestId: (lineMeta[i] && lineMeta[i].requestId) || ("r" + i),
          text: "yaku:" + t
        }))
      });
    }
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {} }),
  body: { appendChild() {} }
};
global.window = global;
global.location = { pathname: "/ep/eci" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
async function atest(name, fn) {
  try {
    sendCount = 0;
    sendError = null;
    content._resetState();
    await fn();
    passed++;
    console.log("  [PASS] " + name);
  } catch (e) {
    console.error("  [FAIL] " + name, e);
    process.exit(1);
  }
}

function setup() {
  content._setState({
    userSettings: {
      engine: "gemini",
      gemini_key: "k",
      gemini_model: "gemini-flash-latest",
      gemini_active_model: "gemini-flash-latest",
      style: "simple",
      context_translation_enabled: false,
      show_notifications: false
    }
  });
  const session = content.switchEpisodeSession("/ep/eci", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true, currentPath: "/ep/eci" });
  return session;
}

(async () => {
  console.log("=== extension context invalidated (ECI) ===\n");

  await atest("1. Extension context invalidated is not retried (sendMessage 1 time)", async () => {
    sendError = "Extension context invalidated";
    const session = setup();
    const items = [{ text: "Hello", cueId: "c1", speaker: null, multiSpeaker: false, start: 0, end: 1 }];
    content.enqueueBatch(items, session, "urgent");
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(sendCount, 1, "ECI does not retry, stops at 1 send");
  });

  await atest("2. early exit releases inFlight with no retry (send 1 time)", async () => {
    sendError = "Extension context invalidated";
    const session = setup();
    const items = [
      { text: "Line A", cueId: "a", speaker: null, multiSpeaker: false, start: 0, end: 1 },
      { text: "Line B", cueId: "b", speaker: null, multiSpeaker: false, start: 1, end: 2 }
    ];
    content.enqueueBatch(items, session, "urgent");
    await new Promise((r) => setTimeout(r, 250));
    const st = content._getState();
    assert.strictEqual(sendCount, 1, "one send, no retry for ECI");
    assert.strictEqual(st.inFlightTexts.size, 0, "inFlight released on early exit");
  });

  console.log("\n" + passed + " tests passed.");
})();
