/**
 * 案I: PREFETCH_AHEAD_SEC = 240 秒先読み窓の検証（オフライン）
 * - 窓内（<= 240 秒先）の cue は urgent/future として送信対象になる
 * - 窓外（> 240 秒先 / futureBeyondWindow）の cue は送信対象にならない
 */
const assert = require("assert");

let sentTexts = [];

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener() {} },
    sendMessage(msg) {
      if (msg && msg.type === "TRANSLATE_BATCH" && Array.isArray(msg.texts)) {
        sentTexts.push(...msg.texts);
      }
      const texts = (msg && msg.texts) || [];
      const lineMeta = (msg && msg.lineMeta) || [];
      return Promise.resolve({
        success: true,
        translationsKeyed: texts.map((t, i) => ({
          requestId: lineMeta[i] && lineMeta[i].requestId ? lineMeta[i].requestId : `r${i}`,
          text: `訳${i}`
        }))
      });
    }
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/win" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

function makeVideo(currentTime, cues) {
  return {
    currentTime,
    textTracks: [{ mode: "hidden", cues, activeCues: null, addEventListener() {} }]
  };
}

let passed = 0;
async function test(name, fn) {
  try {
    content._resetState();
    sentTexts = [];
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

function prepare() {
  content._setState({
    userSettings: {
      engine: "gemini",
      gemini_key: "k",
      gemini_model: "gemini-flash-latest",
      gemini_active_model: "gemini-flash-latest",
      style: "simple"
    }
  });
  const session = content.switchEpisodeSession("/ep/win", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true, currentPath: "/ep/win" });
  if (typeof content.applyDiagStorageFlag === "function") content.applyDiagStorageFlag({ sp_diag: false });
  return session;
}

(async () => {
  console.log("=== content prefetch ahead window (240s) ===\n");

  await test("1. PREFETCH_AHEAD_SEC は 240", () => {
    assert.strictEqual(content.PREFETCH_AHEAD_SEC, 240);
  });

  await test("2. 窓内(<=240)は送信対象・窓外(>240)は futureBeyond で除外", async () => {
    prepare();
    // currentTime=10 → 窓上限 250
    const video = makeVideo(10, [
      { id: "in", text: "InWindow", startTime: 100, endTime: 102 },
      { id: "edge", text: "NearEdge", startTime: 230, endTime: 232 },
      { id: "beyond", text: "BeyondWindow", startTime: 600, endTime: 602 }
    ]);
    await content.triggerPrefetch(video);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(sentTexts.includes("InWindow"), "90秒先の窓内は送信する");
    assert.ok(sentTexts.includes("NearEdge"), "220秒先(<=240)の窓端は送信する");
    assert.ok(!sentTexts.includes("BeyondWindow"), "590秒先(>240)は futureBeyondWindow で送信しない");
  });

  await test("3. 240秒ちょうども境界内（<= 比較）", async () => {
    prepare();
    const video = makeVideo(0, [
      { id: "exact", text: "Exactly240", startTime: 240, endTime: 242 },
      { id: "over", text: "JustOver240", startTime: 241, endTime: 243 }
    ]);
    await content.triggerPrefetch(video);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(sentTexts.includes("Exactly240"), "ちょうど240秒先は窓内");
    assert.ok(!sentTexts.includes("JustOver240"), "241秒先は窓外");
  });

  console.log(`\n${passed} tests passed.`);
})();
