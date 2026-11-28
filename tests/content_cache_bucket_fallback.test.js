/**
 * 3a（兄弟桶フォールバック）＋ 3b（halt 時の cache token 保持）の回帰テスト。
 *
 * 実測で、halt により active=null → cache token が既定 Lite になり、その名前の桶が
 * ストレージに存在しないため 561 件の下訳が 1 件も読めなかった（＝字幕が全滅）。
 * 3a は同一 rev/path/engine/style/ctx の兄弟桶から entries 最大の 1 個だけ復活する。
 * 3b は halt でトークンを動かさない。
 */
const assert = require("assert");

const SEP = "\x1e";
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
global.location = { pathname: "/ep/fb" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

const PATH = "/ep/fb";
const ITEM_A = { cueId: "111122223333444455556666777", text: "First line here.", start: 5.5, end: 7.25, speaker: null, multiSpeaker: false, contextFingerprint: "" };
const ITEM_B = { cueId: "999988887777666655554444333", text: "Second line here.", start: 8.0, end: 9.5, speaker: null, multiSpeaker: false, contextFingerprint: "" };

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
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 60));

function bucketKey(model, style, ctx, path) {
  return "sp_cache_r11_" + encodeURIComponent(path || PATH) + "_gemini_" +
    encodeURIComponent(model) + "_" + (style || "kotera") + "_" + (ctx || "ctx0");
}
function bucketPayload(model, items, style) {
  const lines = {};
  for (const it of items) {
    lines[content.buildTranslationLookupKey(it, style || "kotera")] = {
      orig: it.text, trans: "訳—" + it.cueId.slice(0, 4), speaker: null,
      multiSpeaker: false, start: it.start, end: it.end, cueId: it.cueId
    };
  }
  return { __format: "cue_v2", __revision: 11, __engine: "gemini", __model: model, lines };
}
function reset(activeModel, style) {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: style || "kotera",
    gemini_key: "fake",
    gemini_active_model: activeModel,
    context_translation_enabled: false,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false
  });
}

console.log("=== cache bucket fallback (3a) + token hold (3b) ===\n");

(async () => {
  // ---- 1. パーサ ----
  test("1. parseCacheBucketKey が尾部 4 要素を正しく取る（path に _ があっても）", () => {
    const k = "sp_cache_r11_%2Fep_x_y_gemini_gemini-3.1-flash-lite_kotera_ctx1";
    const info = content.parseCacheBucketKey(k);
    assert.ok(info, "解析失敗");
    assert.strictEqual(info.rev, 11);
    assert.strictEqual(info.engine, "gemini");
    assert.strictEqual(info.model, "gemini-3.1-flash-lite");
    assert.strictEqual(info.style, "kotera");
    assert.strictEqual(info.ctx, "ctx1");
    assert.strictEqual(info.prefix, "sp_cache_r11_%2Fep_x_y");
    assert.strictEqual(content.parseCacheBucketKey("sp_cache_r11_a_gemini_m_kotera"), null);
    assert.strictEqual(content.parseCacheBucketKey("other_key"), null);
  });

  // ---- 2. 兄弟選択の条件 ----
  test("2. pickFallbackSiblingCacheKey は同 style/ctx/path の最大 entries だけ選ぶ", () => {
    const self = bucketKey("gemini-flash-lite-latest", "kotera", "ctx0");
    const vals = {
      [self]: { lines: {} },
      [bucketKey("gemini-3.5-flash-lite", "kotera", "ctx0")]: bucketPayload("gemini-3.5-flash-lite", [ITEM_A]),
      [bucketKey("gemini-3.1-flash-lite", "kotera", "ctx0")]: bucketPayload("gemini-3.1-flash-lite", [ITEM_A, ITEM_B]),
      [bucketKey("gemini-3.1-flash-lite", "simple", "ctx0")]: bucketPayload("gemini-3.1-flash-lite", [ITEM_A], "simple"),
      [bucketKey("gemini-3.1-flash-lite", "kotera", "ctx1")]: bucketPayload("gemini-3.1-flash-lite", [ITEM_A, ITEM_B, ITEM_A])
    };
    const keys = Object.keys(vals);
    const pick = content.pickFallbackSiblingCacheKey(keys, vals, self);
    assert.ok(pick, "兄弟が見つからない");
    assert.strictEqual(pick.count, 2, "最大 entries を選んでいない: " + pick.count);
    assert.strictEqual(pick.info.style, "kotera");
    assert.strictEqual(pick.info.ctx, "ctx0");
    assert.notStrictEqual(pick.key, bucketKey("gemini-3.1-flash-lite", "simple", "ctx0"), "style 違いを拾った");
    assert.notStrictEqual(pick.key, bucketKey("gemini-3.1-flash-lite", "kotera", "ctx1"), "ctx 違いを拾った");
  });
  const ITEM_C = { cueId: "555566667777888899990000111", text: "Third line here.", start: 12.0, end: 13.5, speaker: null, multiSpeaker: false, contextFingerprint: "" };

  // ---- 3. 自桶が無い → 兄弟桶から復活 ----
  reset("gemini-flash-lite-latest");
  store[bucketKey("gemini-3.1-flash-lite", "kotera", "ctx0")] =
    bucketPayload("gemini-3.1-flash-lite", [ITEM_A, ITEM_B]);
  content.switchEpisodeSession(PATH, "kotera");
  await tick();
  test("3a-1. 対象桶が無くても兄弟桶の訳が hit する", () => {
    assert.strictEqual(content.hasStoredTranslation(ITEM_A, "kotera"), true, "ITEM_A が復活しない");
    const got = content.resolveStoredTranslation(ITEM_A, "kotera");
    assert.ok(typeof got === "string" && got.indexOf("訳—") === 0, "resolve 不正: " + got);
    assert.strictEqual(content.hasStoredTranslation(ITEM_B, "kotera"), true, "ITEM_B が復活しない");
  });

  // ---- 4. style が違えばフォールバックしない ----
  reset("gemini-flash-lite-latest", "simple");
  store[bucketKey("gemini-3.1-flash-lite", "kotera", "ctx0")] =
    bucketPayload("gemini-3.1-flash-lite", [ITEM_A]);
  content.switchEpisodeSession(PATH, "simple");
  await tick();
  test("3a-2. style 違いの兄弟桶は採用しない", () => {
    assert.strictEqual(content.hasStoredTranslation(ITEM_A, "simple"), false, "style をまたいで復活した");
  });

  // ---- 5. ctx が違えばフォールバックしない ----
  reset("gemini-flash-lite-latest");
  store[bucketKey("gemini-3.1-flash-lite", "kotera", "ctx1")] =
    bucketPayload("gemini-3.1-flash-lite", [ITEM_A]);
  content.switchEpisodeSession(PATH, "kotera");
  await tick();
  test("3a-3. ctx 違いの兄弟桶は採用しない", () => {
    assert.strictEqual(content.hasStoredTranslation(ITEM_A, "kotera"), false, "ctx をまたいで復活した");
  });

  // ---- 6. 複数兄弟桶は entries 最大の 1 個だけ ----
  reset("gemini-flash-lite-latest");
  store[bucketKey("gemini-3.5-flash-lite", "kotera", "ctx0")] =
    bucketPayload("gemini-3.5-flash-lite", [ITEM_A]);
  store[bucketKey("gemini-3.1-flash-lite", "kotera", "ctx0")] =
    bucketPayload("gemini-3.1-flash-lite", [ITEM_A, ITEM_B]);
  store[bucketKey("gemini-2.5-flash-lite", "kotera", "ctx0")] =
    bucketPayload("gemini-2.5-flash-lite", [ITEM_C]);
  content.switchEpisodeSession(PATH, "kotera");
  await tick();
  test("3a-4. entries 最大の 1 桶だけを採用し、他はマージしない", () => {
    assert.strictEqual(content.hasStoredTranslation(ITEM_B, "kotera"), true, "最大桶の訳が復活しない");
    assert.strictEqual(content.hasStoredTranslation(ITEM_A, "kotera"), true, "共通の訳が無い");
    assert.strictEqual(content.hasStoredTranslation(ITEM_C, "kotera"), false, "別桶までマージしている（1 個限定の違反）");
  });

  // ---- 7. 3b: halt で activeModelId=null になっても token を守る ----
  reset("gemini-3.1-flash-lite");
  content.switchEpisodeSession(PATH, "kotera");
  await tick();
  const keyBefore = content._getState().currentSession.cacheKey;
  content.applyGeminiRuntimeFromStorage({ activeModelId: null, geminiHalt: { active: false } });
  await tick();
  const st7 = content._getState();
  test("3b-1. runtime active=null でも cache token と桶キーは不変", () => {
    assert.strictEqual(st7.userSettings.gemini_active_model, "gemini-3.1-flash-lite", "token が消えた");
    assert.strictEqual(st7.currentSession.cacheKey, keyBefore, "桶キーが動いた（rebind した）");
  });

  // ---- 8. 3b 負例: 非 Lite は従来どおり既定へ戻す ----
  reset("gemini-flash-latest");
  content.switchEpisodeSession(PATH, "kotera");
  await tick();
  content.applyGeminiRuntimeFromStorage({ activeModelId: null, geminiHalt: { active: false } });
  await tick();
  const st8 = content._getState();
  test("3b-2. 非 Lite が残っていたら従来どおりクリアする", () => {
    assert.notStrictEqual(st8.userSettings.gemini_active_model, "gemini-flash-latest", "非 Lite が残った");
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