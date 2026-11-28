/**
 * D6: タブ復帰 visibilitychange / handleVisibilityResume / onDocumentVisibilityChange
 * 現行アーキテクチャ(cue_v2 / translatedCueMap / halt)に適合させた受け入れテスト。
 */
const assert = require("assert");

const listeners = { visibilitychange: [] };
let sendCount = 0;
let visibilityState = "hidden";

function makeVideo(cues = []) {
  const tracks = [{
    mode: "hidden",
    cues,
    activeCues: cues.filter((c) => c.active),
    addEventListener() {}
  }];
  tracks.addEventListener = function () {};
  tracks.onchange = null;
  return {
    currentTime: 10,
    textTracks: tracks,
    addEventListener() {},
    removeEventListener() {}
  };
}

global.document = {
  get visibilityState() { return visibilityState; },
  fullscreenElement: null,
  addEventListener(type, fn) {
    if (!listeners[type]) listeners[type] = [];
    listeners[type].push(fn);
  },
  querySelector() { return global.__testVideo || null; },
  getElementById(id) {
    if (id === "sp-subtitle-container") {
      return global.__subtitleContainer || { innerHTML: "", style: {} };
    }
    return null;
  },
  createElement() { return { style: {}, classList: { add() {}, remove() {} }, appendChild() {} }; },
  body: { appendChild() {} }
};

global.window = global;
global.location = { pathname: "/episodes/s01e01" };
global.getComputedStyle = () => ({ position: "relative" });

global.chrome = {
  runtime: {
    id: "test-ext",
    sendMessage() {
      sendCount++;
      return Promise.resolve({ success: true, translationsKeyed: [{ id: "x", text: "訳" }] });
    },
    onMessage: { addListener() {} }
  },
  storage: {
    local: {
      get: async () => ({ engine: "gemini", gemini_key: "k", style: "kotera", sp_diag: false }),
      set: async () => {}
    },
    onChanged: { addListener() {} }
  }
};

global.__subtitleContainer = { innerHTML: "", style: { setProperty() {}, removeProperty() {} }, classList: { contains: () => false, add() {}, remove() {} } };

let content;
function loadContentFresh() {
  sendCount = 0;
  listeners.visibilitychange = [];
  visibilityState = "hidden";
  delete require.cache[require.resolve("../content.js")];
  content = require("../content.js");
}

loadContentFresh();

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (e) { console.error(`  [FAIL] ${name}`, e); process.exit(1); }
}
async function testAsync(name, fn) {
  try { await fn(); passed++; console.log(`  [PASS] ${name}`); }
  catch (e) { console.error(`  [FAIL] ${name}`, e); process.exit(1); }
}

function baseState(patch) {
  content._setState(Object.assign({
    userSettings: { engine: "gemini", gemini_key: "k", gemini_model: "gemini-flash-latest", style: "kotera" }
  }, patch));
}

console.log("=== content visibility resume ===\n");

test("1. visibilitychange が addEventListener で登録される", () => {
  loadContentFresh();
  assert.ok(listeners.visibilitychange.length >= 1, "visibilitychange が登録されている");
  assert.ok(listeners.visibilitychange.some((fn) => fn === content.onDocumentVisibilityChange),
    "onDocumentVisibilityChange が登録される");
});

test("2. visible 復帰で renderActiveSubtitles が呼ばれる", () => {
  loadContentFresh();
  content._resetState();
  global.location.pathname = "/ep/default";
  baseState({ isCacheLoaded: true, currentPath: "/ep/default" });
  global.__testVideo = makeVideo([{ text: "Hi", id: "h", startTime: 0, endTime: 20, active: true }]);
  content._setState({ currentVideo: global.__testVideo });
  content.resetRenderActiveSubtitlesCallCount();
  visibilityState = "visible";
  content.onDocumentVisibilityChange();
  assert.ok(content.getRenderActiveSubtitlesCallCount() >= 1, "復帰時に描画が走る");
});

test("3. isCacheLoaded=false では send しない", () => {
  loadContentFresh();
  content._resetState();
  global.location.pathname = "/ep/default";
  baseState({ isCacheLoaded: false, currentPath: "/ep/default" });
  global.__testVideo = makeVideo([{ text: "Hi", id: "h", startTime: 0, endTime: 20, active: true }]);
  content._setState({ currentVideo: global.__testVideo });
  sendCount = 0;
  visibilityState = "visible";
  content.onDocumentVisibilityChange();
  assert.strictEqual(sendCount, 0, "キャッシュ未読込なら送信しない");
});

test("4. halt 中は再送しない", () => {
  loadContentFresh();
  content._resetState();
  global.location.pathname = "/ep/default";
  baseState({
    isCacheLoaded: true,
    currentPath: "/ep/default",
    userSettings: { engine: "gemini", gemini_key: "k", style: "kotera", gemini_halt_active: true }
  });
  global.__testVideo = makeVideo([{ text: "Hi", id: "h", startTime: 0, endTime: 20, active: true }]);
  content._setState({ currentVideo: global.__testVideo });
  assert.strictEqual(content.maybeSendHaltReevalProbe(), false);
  sendCount = 0;
  visibilityState = "visible";
  content.onDocumentVisibilityChange();
  assert.strictEqual(sendCount, 0, "halt 中は復帰でも送信しない");
});

test("5. 保存済み cue で API 再送しない", () => {
  loadContentFresh();
  content._resetState();
  global.location.pathname = "/ep/default";
  baseState({ isCacheLoaded: true, currentPath: "/ep/default" });
  const cue = { text: "Already translated line", id: "c1", startTime: 0, endTime: 30, active: true };
  const item = content.cueLineMeta(cue);
  content.storeTranslationResult(item, "訳済み", "kotera");
  global.__testVideo = makeVideo([cue]);
  content._setState({ currentVideo: global.__testVideo });
  sendCount = 0;
  visibilityState = "visible";
  content.onDocumentVisibilityChange();
  assert.strictEqual(sendCount, 0, "保存済み行は再送しない");
});

test("6. pathname 変化で switchEpisodeSession が走る", () => {
  loadContentFresh();
  content._resetState();
  baseState({ isCacheLoaded: true, currentPath: "/episodes/s01e01" });
  global.location.pathname = "/episodes/s01e02";
  global.__testVideo = makeVideo();
  content._setState({ currentVideo: global.__testVideo });
  visibilityState = "visible";
  content.onDocumentVisibilityChange();
  const st = content._getState();
  assert.strictEqual(st.currentPath, "/episodes/s01e02", "パスが更新される");
  assert.strictEqual(st.isCacheLoaded, false, "再読込待ちで isCacheLoaded=false");
});

console.log(`\n${passed} tests passed.`);
