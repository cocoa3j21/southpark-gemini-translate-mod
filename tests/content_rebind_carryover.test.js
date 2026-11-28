/**
 * rebind 時の下訳引き継ぎ（Fix 2）の回帰テスト。
 *
 * 桶キーは sp_cache_r<rev>_<path>_gemini_<model>_<style>_<ctx> でモデル名を含むが、
 * ルックアップキー（cue|cueId|start|end|sp|ms[|ctxfp]）は含まない。
 * 従来は rebind 時に translatedCueMap.clear() していたため、モデルが替わっただけで
 * 同一 episode の下訳が一斉に消え、字幕が落ちていた（実機ログで確認）。
 */
const assert = require("assert");

const store = {};
global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: async () => ({}),
    lastError: null
  },
  storage: {
    local: {
      get: async (key) => {
        if (key === null || key === undefined) return { ...store };
        if (typeof key === "string") return { [key]: store[key] };
        const out = {};
        for (const k of [].concat(key)) out[k] = store[k];
        return out;
      },
      set: async (obj) => {
        Object.assign(store, obj);
      }
    },
    onChanged: { addListener: () => {} }
  }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/carry" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    failed++;
    console.error(`  [FAIL] ${name}`, e.message);
  }
}

function fakeVideo(id) {
  return { _spAttachId: id, currentTime: 10.5, paused: false, textTracks: { length: 0 }, addEventListener: () => {} };
}

const ITEM = {
  cueId: "918273645500112233445566778",
  text: "We should go on a cruise or something.",
  start: 10.5,
  end: 12.25,
  speaker: null,
  multiSpeaker: false,
  contextFingerprint: ""
};

function setup(o) {
  const opt = o || {};
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  const style = opt.style || "kotera";
  content.applyStoredSettings({
    engine: "gemini",
    style,
    gemini_key: "fake",
    context_translation_enabled: opt.ctx === true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false
  });
  content._setState({ currentVideo: fakeVideo(opt.videoId || "sp-v1") });
  content.switchEpisodeSession(opt.path || "/ep/carry", style);
  content.storeTranslationResult(ITEM, "クルーズかに何かないもの行こう", style);
  return content._getState();
}

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 40));

console.log("=== rebind carry-over (Fix 2) ===\n");

(async () => {
  // ---- 1. 前提 ----
  const s0 = setup({});
  test("1. 前提: 訳がメモリに入り hasStoredTranslation が true", () => {
    assert.ok(s0.translatedCueMap.size >= 1, "translatedCueMap が空");
    assert.strictEqual(content.hasStoredTranslation(ITEM, "kotera"), true, "hasStoredTranslation false");
    assert.strictEqual(s0.currentSession.videoId, "sp-v1", "videoId が記録されていない");
  });

  // ---- 2. モデルだけ変わった rebind ----
  const beforeKey = content._getState().currentSession.cacheKey;
  content.applyGeminiRuntimeFromStorage({ activeModelId: "gemini-3.5-flash-lite", geminiHalt: { active: false } });
  await tick(80);
  const s1 = content._getState();
  test("2. モデル切替で桶は変わるが訳は保持される", () => {
    assert.notStrictEqual(s1.currentSession.cacheKey, beforeKey, "cacheKey が変わっていない（rebind 未発火）");
    assert.strictEqual(s1.currentSession.model, "gemini-3.5-flash-lite", "model が未反映");
    assert.strictEqual(content.hasStoredTranslation(ITEM, "kotera"), true, "モデル切替で訳が消えた（Fix 2 未作動）");
    assert.ok(s1.translatedCueMap.size >= 1, "translatedCueMap が空になった");
  });

  test("3. 引き継いだ訳は resolve で hit する", () => {
    const got = content.resolveStoredTranslation(ITEM, "kotera");
    assert.ok(typeof got === "string" && got.length > 0, "resolve が空: " + got);
  });
  // ---- 4. ctx が変われば引き継がない ----
  setup({ ctx: false });
  content._setState({ userSettings: { context_translation_enabled: true } });
  content.rebindEpisodeCacheContext({ reason: "test_ctx_change" });
  await tick();
  const s2 = content._getState();
  test("4. ctx 変更では訳を破棄する（別文脈の混入防止）", () => {
    assert.strictEqual(s2.translatedCueMap.size, 0, "ctx をまたいで引き継がれた: " + s2.translatedCueMap.size);
  });

  // ---- 5. video が変われば引き継がない ----
  setup({ ctx: false, videoId: "sp-v1" });
  content._setState({ currentVideo: fakeVideo("sp-v2") });
  content.rebindEpisodeCacheContext({ reason: "test_video_swap" });
  await tick();
  const s3 = content._getState();
  test("5. video 差替では訳を破棄する", () => {
    assert.strictEqual(s3.translatedCueMap.size, 0, "video をまたいで引き継がれた: " + s3.translatedCueMap.size);
  });

  // ---- 6. style が変われば引き継がない ----
  setup({ style: "kotera" });
  content._setState({ userSettings: { style: "simple" } });
  content.rebindEpisodeCacheContext({ reason: "test_style_change" });
  await tick();
  const s4 = content._getState();
  test("6. style 変更では訳を破棄する", () => {
    assert.strictEqual(s4.translatedCueMap.size, 0, "style をまたいで引き継がれた: " + s4.translatedCueMap.size);
  });

  // ---- 7. 同一条件なら保持（手動 rebind） ----
  setup({ style: "kotera", ctx: false, videoId: "sp-v1" });
  content.rebindEpisodeCacheContext({ reason: "test_same_ctx" });
  await tick();
  const s5 = content._getState();
  test("7. 同一 episode / video / style / ctx なら保持される", () => {
    assert.ok(s5.translatedCueMap.size >= 1, "同一条件で破棄された");
    assert.strictEqual(content.hasStoredTranslation(ITEM, "kotera"), true, "訳が消えた");
  });

  // ---- 8. 判定関数の網羅 ----
  test("8. canCarryCacheContext の条件網羅", () => {
    const base = { path: "/e", style: "kotera", contextTranslationEnabled: false, revision: 11, videoId: "v1" };
    assert.strictEqual(content.canCarryCacheContext(base, { ...base }).ok, true);
    assert.strictEqual(content.canCarryCacheContext({ ...base, videoId: null }, { ...base }).ok, true, "未記録 video は許す");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, videoId: "v2" }).reason, "video");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, style: "simple" }).reason, "style");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, path: "/other" }).reason, "path");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, contextTranslationEnabled: true }).reason, "ctx");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, revision: 12 }).reason, "revision");
    assert.strictEqual(content.canCarryCacheContext(base, { ...base, videoId: null }).reason, "no-video-id");
    assert.strictEqual(content.canCarryCacheContext(null, base).reason, "missing-context");
  });

  if (failed > 0) {
    console.error(`\n${failed} FAILED`);
    process.exit(1);
  }
  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});