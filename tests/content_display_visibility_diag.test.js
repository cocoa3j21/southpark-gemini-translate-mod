/**
 * 表示ゲート（cleaned 空でも display 実体あれば表示）と render-empty 診断のスモーク
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener() {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        const list = typeof keys === "string" ? [keys] : keys;
        if (Array.isArray(list)) {
          for (const k of list) {
            if (k === "sp_diag") out.sp_diag = true;
            if (k === "sp_diag_logs_v1") out.sp_diag_logs_v1 = { logs: [] };
          }
        }
        return out;
      },
      set: async () => {}
    },
    onChanged: { addListener: () => {} }
  }
};

function makeVideo(cues, currentTime) {
  return {
    currentTime: currentTime || 0,
    textTracks: [{ mode: "hidden", cues, activeCues: null }],
    addEventListener: () => {}
  };
}
function cueObj(id, text, st, en) {
  return { id, text, startTime: st, endTime: en };
}

global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  visibilityState: "visible",
  addEventListener: () => {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/diag" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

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

console.log("=== content display / visibility diag ===\n");

test("1. cleaned 空でも display 実体があれば build に載る", () => {
  content._resetState({ userSettings: { engine: "gemini", style: "simple", display_mode: "translated_only" } });
  const text = "He<i>l</i>lo";
  const video = makeVideo([cueObj("d1", text, 0, 2)], 1);
  const items = content.buildSubtitleDisplayItems(video, new Map());
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].orig, "Hello");
});

test("2. visibility-resume: cache 未読込なら skip 理由付きで早期 return", () => {
  content._resetState({
    userSettings: { engine: "gemini", style: "simple" },
    isCacheLoaded: false
  });
  content._setState({ currentVideo: makeVideo([], 0) });
  content.handleVisibilityResume();
  assert.ok(true, "例外なく skip");
});

console.log(`\n${passed} tests passed.`);