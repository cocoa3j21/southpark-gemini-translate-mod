/**
 * 設定キー：cacheBaseAlias / cacheAliasAutoGc / aliasGcTriggerRatio の回帰テスト。
 *
 * - createDefaultUserSettings の既定値（full / true / 0.85）
 * - applyStoredSettings で保存済み値が反映されること
 * - runAliasAutoGc で aliasGcTriggerRatio が上書きされること
 * - 未設定時は 0.85 を維持すること
 */
const assert = require("assert");

const QUOTA = 10 * 1024 * 1024;
let store = {};
let usageBase = 0;
let setThrows = false;

global.chrome = {
  runtime: {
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
        if (setThrows) throw new Error("quota exceeded (fake)");
        Object.assign(store, obj);
      },
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete store[k];
      },
      getBytesInUse: async () => usageBase + JSON.stringify(store).length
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
global.location = { pathname: "/episodes/now/south-park-now" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

function testAsync(name, fn) {
  cases.push([name, fn]);
}

console.log("=== settings: cacheBaseAlias / cacheAliasAutoGc / aliasGcTriggerRatio ===\n");

testAsync("1. applyStoredSettings で保存済み値が反映され、未設定時は既定値（full / true / 0.85）を維持", async () => {
  content._resetState();
  content.applyStoredSettings({});
  const def = content._getState().userSettings;
  assert.strictEqual(def.cacheBaseAlias, "full", "cacheBaseAlias の既定が full でない");
  assert.strictEqual(def.cacheAliasAutoGc, true, "cacheAliasAutoGc の既定が true でない");
  assert.strictEqual(def.aliasGcTriggerRatio, 0.85, "aliasGcTriggerRatio の既定が 0.85 でない");

  content._resetState();
  content.applyStoredSettings({
    cacheBaseAlias: "slim",
    cacheAliasAutoGc: false,
    aliasGcTriggerRatio: 0.9
  });
  const s = content._getState().userSettings;
  assert.strictEqual(s.cacheBaseAlias, "slim", "cacheBaseAlias が反映されていない");
  assert.strictEqual(s.cacheAliasAutoGc, false, "cacheAliasAutoGc が反映されていない");
  assert.strictEqual(s.aliasGcTriggerRatio, 0.9, "aliasGcTriggerRatio が反映されていない");
});

testAsync("3. aliasGcTriggerRatio 未設定時は 0.85 を維持", async () => {
  content._resetState();
  content.applyStoredSettings({
    cacheBaseAlias: "full",
    cacheAliasAutoGc: true
  });
  const s = content._getState().userSettings;
  assert.strictEqual(s.aliasGcTriggerRatio, 0.85, "未設定時の aliasGcTriggerRatio が 0.85 でない");
});

testAsync("4. runAliasAutoGc で aliasGcTriggerRatio が上書きされる（0.9 では発火しない）", async () => {
  store = {};
  usageBase = Math.round(QUOTA * 0.86) - JSON.stringify(store).length;
  setThrows = false;

  content._resetState();
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false,
    cacheBaseAlias: "full",
    cacheAliasAutoGc: true,
    aliasGcTriggerRatio: 0.9
  });

  // 86% は 0.9（90%）未満なので発火しない
  const res = await content.runAliasAutoGc();
  assert.strictEqual(res, null, "0.9 未満で発火した");
});

testAsync("5. runAliasAutoGc で aliasGcTriggerRatio が上書きされる（0.85 では発火する）", async () => {
  store = {};
  const ep = { ep1: 10 };
  const lines = {};
  for (let i = 0; i < 10; i++) lines[`aline${i}`] = { t: "訳" + i, c: "777", s: null, m: false, a: "ctxph1:aaaaaaaaaa:bbbbbbbbbb:p" };
  lines["normal0"] = { orig: "orig 0", trans: "訳0", speaker: null, multiSpeaker: false, start: 0, end: 0, cueId: "777", contextFingerprint: "" };
  store[`sp_cache_r11_%2Fepisodes%2Fep1%2Fsouth-park-ep1_gemini_gemini-3.5-flash-lite_kotera_ctx1`] = { __format: 2, lines };

  usageBase = Math.max(0, Math.round(QUOTA * 0.86) - JSON.stringify(store).length);

  content._resetState();
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false,
    cacheBaseAlias: "full",
    cacheAliasAutoGc: true,
    aliasGcTriggerRatio: 0.85
  });

  const res = await content.runAliasAutoGc();
  assert.ok(res, "0.85 で発火しなかった（usedPct 86% > 85%）");
});

(async () => {
  for (const [name, fn] of cases) {
    try {
      if (fn.constructor.name === "AsyncFunction") {
        await fn();
      } else {
        fn();
      }
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (e) {
      console.error(`  [FAIL] ${name}`, e);
      process.exit(1);
    }
  }
  console.log(`\n${passed} tests passed.`);
})();
