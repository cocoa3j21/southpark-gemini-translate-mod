/**
 * A案（保存時 prune: 同じ訳の旧 ctxfp 世代だけを落とす）の検証。
 *
 * 実測 2026-11-28: multiKeyCues=2193 / maxKeysPerCue=6 / そのうち 2086 群は
 * 「ベースキー + ctxfpキー」の Fix 4a 別名ペア（＝意図的で消してはいけない）。
 * 訳文同一 1779 群だけが実際の削減対象。
 */
const assert = require("assert");

const SEP = "\x1e";
const store = {};
global.chrome = {
  runtime: {
    id: "test-extension-id",
    getURL: (p) => "chrome-extension://test-extension-id/" + String(p || ""),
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
global.location = { pathname: "/ep/fpprune" };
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
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

const baseKey = (cueId, start, end) => ["cue", cueId, start, end, "", "0"].join(SEP);
const fpKey = (cueId, start, end, fp) => ["cue", cueId, start, end, "", "0", "ctxfp", fp].join(SEP);
const line = (trans) => ({ trans, orig: "o", speaker: null, multiSpeaker: false, start: null, end: null, cueId: null });

function fresh(pathname) {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false
  });
  return content.switchEpisodeSession(pathname || "/ep/fpprune", "kotera");
}

console.log("=== A案: cache fp variant prune on save ===\n");

test("0. 定数: ctxfp 世代の報告閾値は 2", () => {
  assert.strictEqual(content.MAX_CTXFP_VARIANTS_PER_CUE, 2);
});

test("1. 同じ訳の旧 ctxfp 世代だけが落ち、ベース別名は必ず残る", () => {
  const prev = {
    [baseKey("c1", "10", "12")]: line("訳一"),
    [fpKey("c1", "10", "12", "ctxp1:c1:A:prior")]: line("訳一"),
    [fpKey("c1", "10", "12", "ctxp1:c1:B:prior")]: line("訳一")
  };
  const next = { [fpKey("c1", "10", "12", "ctxp1:c1:C:prior")]: line("訳一") };
  const r = content.prunePrevLinesSupersededByFp(prev, next);
  assert.strictEqual(r.removed, 2, "removed=" + r.removed);
  assert.strictEqual(r.removedSameTrans, 2);
  assert.strictEqual(r.keptAlias, 1, "ベース別名を落とした");
  assert.ok(r.lines[baseKey("c1", "10", "12")], "ベース別名が消えている");
  assert.strictEqual(Object.keys(r.lines).length, 1);
});

test("2. 訳文が違う行は削除しない（上限超過でも保持）", () => {
  const prev = {
    [fpKey("c2", "20", "22", "ctxp1:c2:A:prior")]: line("訳A"),
    [fpKey("c2", "20", "22", "ctxp1:c2:B:prior")]: line("訳B"),
    [fpKey("c2", "20", "22", "ctxp1:c2:C:prior")]: line("訳C")
  };
  const next = { [fpKey("c2", "20", "22", "ctxp1:c2:D:prior")]: line("訳D") };
  const r = content.prunePrevLinesSupersededByFp(prev, next);
  assert.strictEqual(r.removed, 0, "訳の違う行を消した: " + JSON.stringify(Object.keys(r.lines)));
  assert.strictEqual(Object.keys(r.lines).length, 3);
  assert.strictEqual(r.overCapCues, 1, "上限超過を報告していない");
});

test("3. 今回触っていない cueId はそのまま", () => {
  const prev = {
    [baseKey("c3", "30", "32")]: line("訳三"),
    [fpKey("c3", "30", "32", "ctxp1:c3:A:prior")]: line("訳三")
  };
  const r = content.prunePrevLinesSupersededByFp(prev, { [fpKey("cX", "1", "2", "ctxp1:cX:A:prior")]: line("別") });
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(Object.keys(r.lines).length, 2);
});

test("4. 混合（同一訳と別訳）では同一訳だけ落とす", () => {
  const prev = {
    [fpKey("c4", "40", "42", "ctxp1:c4:A:prior")]: line("同じ"),
    [fpKey("c4", "40", "42", "ctxp1:c4:B:prior")]: line("別の言い回し"),
    [fpKey("c4", "40", "42", "ctxp1:c4:C:prior")]: line("同じ")
  };
  const next = { [fpKey("c4", "40", "42", "ctxp1:c4:Z:prior")]: line("同じ") };
  const r = content.prunePrevLinesSupersededByFp(prev, next);
  assert.strictEqual(r.removed, 2, "removed=" + r.removed);
  assert.ok(r.lines[fpKey("c4", "40", "42", "ctxp1:c4:B:prior")], "別の言い回しを消した");
});

test("5. 入力を汚染しない（prevLines / newLines は不変）", () => {
  const prev = { [fpKey("c5", "1", "2", "ctxp1:c5:A:prior")]: line("訳") };
  const next = { [fpKey("c5", "1", "2", "ctxp1:c5:B:prior")]: line("訳") };
  const prevSnapshot = Object.keys(prev).join(",");
  const nextSnapshot = Object.keys(next).join(",");
  content.prunePrevLinesSupersededByFp(prev, next);
  assert.strictEqual(Object.keys(prev).join(","), prevSnapshot, "prevLines が書き換わった");
  assert.strictEqual(Object.keys(next).join(","), nextSnapshot, "newLines が書き換わった");
});

test("6. prevLines 空なら削除ゼロ（lines は空）", () => {
  const next = { [baseKey("c6", "1", "2")]: line("訳") };
  const r = content.prunePrevLinesSupersededByFp({}, next);
  assert.strictEqual(r.removed, 0);
  assert.deepStrictEqual(Object.keys(r.lines), []);
});

test("7. cue 形式でないキー（slot / txt）は触らない", () => {
  const prev = {
    ["slot" + SEP + "c7" + SEP + "1"]: line("訳"),
    ["txt" + SEP + "Hi"]: line("訳"),
    [fpKey("c7", "1", "2", "ctxp1:c7:A:prior")]: line("訳")
  };
  const next = { [fpKey("c7", "1", "2", "ctxp1:c7:B:prior")]: line("訳") };
  const r = content.prunePrevLinesSupersededByFp(prev, next);
  assert.strictEqual(r.removed, 1, "cue 以外を消した/cue を残した: " + r.removed);
  assert.ok(r.lines["slot" + SEP + "c7" + SEP + "1"], "slot キーが消えた");
  assert.ok(r.lines["txt" + SEP + "Hi"], "txt キーが消えた");
});

(async () => {
  await testAsync("8. 実保存経路: debounce 後のストレージから旧世代が消え、別名は残る", async () => {
    const session = fresh("/episodes/fpprune-e2e");
    const item = {
      text: "Hello there.",
      cueId: "cueE2E",
      start: 10,
      end: 12,
      speaker: null,
      multiSpeaker: false,
      contextFingerprint: "ctxp1:cueE2E:NEW:prior"
    };
    const fpNew = content.buildTranslationLookupKey(item, "kotera");
    assert.ok(fpNew.includes("ctxfp"), "前提: fp 付きキーが作れていない " + fpNew);
    const kBase = content.buildTranslationLookupKey({ ...item, contextFingerprint: "" }, "kotera");
    const kOldA = fpKey("cueE2E", "10", "12", "ctxp1:cueE2E:OLD-A:prior");
    const kOldB = fpKey("cueE2E", "10", "12", "ctxp1:cueE2E:OLD-B:prior");
    const kOldDiff = fpKey("cueE2E", "10", "12", "ctxp1:cueE2E:OLD-C:prior");
    store[session.cacheKey] = {
      __format: "cue_v2",
      __revision: content.TRANSLATION_REVISION,
      __engine: "gemini",
      __model: session.model,
      lines: {
        [kBase]: line("ごきげんよう"),
        [kOldA]: line("ごきげんよう"),
        [kOldB]: line("ごきげんよう"),
        [kOldDiff]: line("さようなら")
      }
    };
    content._getState().translatedCueMap.set(fpNew, line("ごきげんよう"));
    content.scheduleSaveEpisodeCache(session);
    await new Promise((r) => setTimeout(r, 1100));
    const saved = store[session.cacheKey];
    assert.ok(saved.lines[fpNew], "今回の訳が保存されていない");
    assert.ok(saved.lines[kBase], "ベース別名が消えた（Fix 4a の救済喪失）");
    assert.ok(!saved.lines[kOldA], "同じ訳の旧世代 A が残っている");
    assert.ok(!saved.lines[kOldB], "同じ訳の旧世代 B が残っている");
    assert.ok(saved.lines[kOldDiff], "訳の違う行まで消えた");
    const st2 = content._getState();
    assert.strictEqual(st2.cacheFpPruneTotal, 2, "prune 実績が記録されていない: " + st2.cacheFpPruneTotal);
    assert.strictEqual(st2.lastCacheFpPrune.keptAlias >= 1, true, "keptAlias が記録されていない");
  });

  await testAsync("9. 訳が 1 世代しか無い通常ケースは無変更（削除ゼロ）", async () => {
    const session = fresh("/episodes/fpprune-clean");
    const item = {
      text: "Stonly.",
      cueId: "cueClean",
      start: 20,
      end: 22,
      speaker: null,
      multiSpeaker: false,
      contextFingerprint: "ctxp1:cueClean:A:prior"
    };
    const kFp = content.buildTranslationLookupKey(item, "kotera");
    const kBase = content.buildTranslationLookupKey({ ...item, contextFingerprint: "" }, "kotera");
    store[session.cacheKey] = {
      __format: "cue_v2",
      __revision: content.TRANSLATION_REVISION,
      __engine: "gemini",
      __model: session.model,
      lines: { [kBase]: line("訳"), [kFp]: line("訳") }
    };
    content._getState().translatedCueMap.set(kFp, line("訳"));
    content.scheduleSaveEpisodeCache(session);
    await new Promise((r) => setTimeout(r, 1100));
    const saved = store[session.cacheKey];
    assert.ok(saved.lines[kBase] && saved.lines[kFp], "通常ケースで訳が減った");
    assert.strictEqual(content._getState().cacheFpPruneTotal, 0, "不要な prune が発火した");
  });

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})();

