/**
 * E2: alias 軽量化（cacheBaseAlias = "slim"）の回帰テスト。
 *
 * - alias は「窓ズレ照合に必要な最小限」（t/c/s/m/a）だけを保存する
 * - ctxfp は 40bit ハッシュに圧縮（ctxph1:…）し、読みでは表示側 fp も同じ圧縮で比較する
 * - 既定 "full" の挙動は不変（既存 content_ctxfp_base_alias.test.js が担保）
 */
const assert = require("assert");

const store = {};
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
      set: async (obj) => Object.assign(store, obj),
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete store[k];
      },
      getBytesInUse: async () => JSON.stringify(store).length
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
global.location = { pathname: "/episodes/slimtest/south-park-slim" };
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

const STYLE = "kotera";
const TARGET = "778899001122334455667788";

function mkItem(fp, text) {
  return {
    cueId: TARGET,
    text: text || "We should go on a cruise or something.",
    start: 38.5,
    end: 41.2,
    speaker: null,
    multiSpeaker: false,
    contextFingerprint: fp
  };
}

function fresh(extra) {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: STYLE,
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false,
    ...(extra || {})
  });
  content.switchEpisodeSession("/episodes/slimtest/south-park-slim", STYLE);
}

console.log("=== E2 slim alias ===\n");

test("1. full（既定）の alias は orig/start/end を持つ（従来どおり）", () => {
  fresh();
  const item = mkItem(`ctxp1:${TARGET}:A:prior`);
  content.storeTranslationResult(item, "クルーズに行こう", STYLE);
  const map = content._getState().translatedCueMap;
  const alias = map.get(content.baseLookupKeyFor(item, STYLE));
  assert.ok(alias, "alias が無い");
  assert.strictEqual(alias.trans, "クルーズに行こう");
  assert.strictEqual(typeof alias.orig, "string", "full では orig を持つ");
  assert.strictEqual(typeof alias.start, "number", "full では start を持つ");
  assert.ok(alias.aliasOfFp && alias.aliasOfFp.startsWith("ctxp1:"), "full は生 fp を保持");
});

test("2. slim の alias は t/c/s/m/a のみ（orig/start/end を持たない）", () => {
  fresh({ cacheBaseAlias: "slim" });
  const item = mkItem(`ctxp1:${TARGET}:A:prior`);
  content.storeTranslationResult(item, "クルーズに行こう", STYLE);
  const alias = content._getState().translatedCueMap.get(content.baseLookupKeyFor(item, STYLE));
  assert.ok(alias, "alias が無い");
  assert.strictEqual(alias.t, "クルーズに行こう", "t に訳が入る");
  assert.strictEqual(alias.c, TARGET, "c に cueId が入る");
  assert.strictEqual(alias.orig, undefined, "slim は orig を持たない");
  assert.strictEqual(alias.start, undefined, "slim は start を持たない");
  assert.strictEqual(alias.contextFingerprint, undefined, "slim は contextFingerprint を持たない");
  assert.strictEqual(alias.aliasOfFp, undefined, "slim は生 fp を持たない");
});

test("3. slim の a は ctxph1: で始まる（圧縮されている）", () => {
  fresh({ cacheBaseAlias: "slim" });
  const item = mkItem(`ctxp1:${TARGET}:A:prior|B:prior`);
  content.storeTranslationResult(item, "訳", STYLE);
  const alias = content._getState().translatedCueMap.get(content.baseLookupKeyFor(item, STYLE));
  assert.ok(alias.a.startsWith("ctxph1:"), "圧縮形式でない: " + alias.a);
  assert.ok(alias.a.includes(":p"), "role が p に短縮されていない: " + alias.a);
  assert.ok(!alias.a.includes(String(TARGET)), "cueId が残っている（圧縮されていない）");
});

test("4. slim でも窓ズレ（suffix 関係）で救済される", () => {
  fresh({ cacheBaseAlias: "slim" });
  const stored = mkItem(`ctxp1:${TARGET}:A:prior|B:prior`, "保存時の原文");
  content.storeTranslationResult(stored, "救済される訳", STYLE);
  const aliasKey = content.baseLookupKeyFor(stored, STYLE);
  const map = content._getState().translatedCueMap;
  assert.ok(map.has(aliasKey), "alias が保存されていない");
  map.delete(content.buildTranslationLookupKey(stored, STYLE));
  const display = mkItem(`ctxp1:${TARGET}:X:prior|A:prior|B:prior`, "表示時の原文");
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), "救済される訳", "slim で救済されない");
});

test("5. slim でも無関係な文脈は引かない（#5b 契約の維持）", () => {
  fresh({ cacheBaseAlias: "slim" });
  const stored = mkItem(`ctxp1:${TARGET}:A:prior|B:prior`);
  content.storeTranslationResult(stored, "救済される訳", STYLE);
  const map = content._getState().translatedCueMap;
  map.delete(content.buildTranslationLookupKey(stored, STYLE));
  const display = mkItem(`ctxp1:${TARGET}:P:prior|Q:prior|R:prior|S:prior`);
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), null, "無関係な文脈で引いてしまった");
});
test("6. slim でも target cueId が違えば引かない", () => {
  fresh({ cacheBaseAlias: "slim" });
  const stored = mkItem(`ctxp1:${TARGET}:A:prior|B:prior`);
  content.storeTranslationResult(stored, "救済される訳", STYLE);
  const map = content._getState().translatedCueMap;
  map.delete(content.buildTranslationLookupKey(stored, STYLE));
  const display = mkItem("ctxp1:999999:999:X:prior|A:prior|B:prior");
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), null, "target 違いで引いた");
});

test("7. slim でも prior 0.5＋following 一致（C 案）は受理する", () => {
  fresh({ cacheBaseAlias: "slim" });
  const stored = mkItem(`ctxp1:${TARGET}:A:prior|B:prior|F:following`);
  content.storeTranslationResult(stored, "C案の訳", STYLE);
  const map = content._getState().translatedCueMap;
  map.delete(content.buildTranslationLookupKey(stored, STYLE));
  const display = mkItem(`ctxp1:${TARGET}:B:prior|C:prior|F:following`);
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), "C案の訳", "C 案が壊れている");
});

test("8. slim でも prior 0.25 は following 一致でも拒否する", () => {
  fresh({ cacheBaseAlias: "slim" });
  const stored = mkItem(`ctxp1:${TARGET}:A:prior|B:prior|C:prior|D:prior|F:following`);
  content.storeTranslationResult(stored, "拒否される訳", STYLE);
  const map = content._getState().translatedCueMap;
  map.delete(content.buildTranslationLookupKey(stored, STYLE));
  const display = mkItem(`ctxp1:${TARGET}:D:prior|W:prior|X:prior|Y:prior|F:following`);
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), null, "0.25 を受理した");
});

test("9. compactCtxFingerprint は安定・圧縮・非 ctxp は空文字", () => {
  const fp = `ctxp1:${TARGET}:A:prior|B:prior|F:following`;
  const a = content.compactCtxFingerprint(fp);
  const b = content.compactCtxFingerprint(fp);
  assert.strictEqual(a, b, "同じ入力で出力が変わる");
  assert.ok(a.startsWith("ctxph1:"), "形式が違う: " + a);
  assert.ok(a.length < fp.length, "圧縮されていない");
  assert.strictEqual(content.compactCtxFingerprint("fp-a"), "", "非 ctxp は空文字であるべき");
  assert.strictEqual(content.compactCtxFingerprint(""), "", "空入力は空文字であるべき");
});

test("10. 旧形式（full alias）と slim が混在しても両方解決できる", () => {
  fresh({ cacheBaseAlias: "slim" });
  const legacyItem = mkItem(`ctxp1:${TARGET}:A:prior|B:prior`);
  const legacyKey = content.baseLookupKeyFor(legacyItem, STYLE);
  content._getState().translatedCueMap.set(legacyKey, {
    orig: legacyItem.text,
    trans: "旧形式の訳",
    speaker: null,
    multiSpeaker: false,
    start: legacyItem.start,
    end: legacyItem.end,
    cueId: legacyItem.cueId,
    contextFingerprint: "",
    aliasOfFp: `ctxp1:${TARGET}:A:prior|B:prior`
  });
  const display = mkItem(`ctxp1:${TARGET}:X:prior|A:prior|B:prior`);
  assert.strictEqual(content.resolveStoredTranslation(display, STYLE), "旧形式の訳", "旧形式が読めない");
});

console.log(`\n${passed} tests passed.`);