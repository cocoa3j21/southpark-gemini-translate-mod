/**
 * Fix 4a: ctxfp（文脈指紋）ドリフト対策の回帰テスト。
 *
 * 指紋は track.cues の隣接窓から作られるため、前後 cue の増減・統合・text 遅延ロードで
 * 後から変わる。実測で accept 時のキーと表示時のキーが index 7（指紋値）だけズレ、
 * matchesAnyStored:false となって同じ行なのに保存済み訳が永久に引けなかった（＝字幕が切れる）。
 *
 * 4a: 受領時は ctxfp 付きキー＋ベースキー（ctxfp なし）へ別名保存（ベース既存なら上書きしない）、
 *     読みは ctxfp 付き → ベース の順。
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
      set: async (obj) => Object.assign(store, obj)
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
global.location = { pathname: "/ep/alias" };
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
function mkItem(fp) {
  return {
    cueId: "778899001122334455667788",
    text: "We should go on a cruise or something.",
    start: 38.5,
    end: 41.2,
    speaker: null,
    multiSpeaker: false,
    contextFingerprint: fp
  };
}

function fresh() {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: STYLE,
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false
  });
  content.switchEpisodeSession("/ep/alias", STYLE);
}

console.log("=== ctxfp base-key alias (Fix 4a) ===\n");

test("1. baseLookupKeyFor は ctxfp を落としたキーを返す", () => {
  fresh();
  const withFp = mkItem("ctxp1:778899001122334455667788:A:prior");
  const full = content.buildTranslationLookupKey(withFp, STYLE);
  const base = content.baseLookupKeyFor(withFp, STYLE);
  assert.notStrictEqual(full, base, "ctxfp が落ちても同じキーになっている");
  assert.ok(full.includes("ctxfp"), "full 側に ctxfp が無い");
  assert.ok(!base.includes("ctxfp"), "base 側に ctxfp が残っている");
  const noFp = mkItem("");
  assert.strictEqual(content.baseLookupKeyFor(noFp, STYLE), content.buildTranslationLookupKey(noFp, STYLE));
});

test("2. 受領時に ctxfp 付き＋ベースキーの 2 件を別名保存する", () => {
  fresh();
  const item = mkItem("ctxp1:778899001122334455667788:A:prior");
  assert.strictEqual(content.storeTranslationResult(item, "クルーズに行こう", STYLE), true, "保存されなかった");
  const map = content._getState().translatedCueMap;
  assert.strictEqual(map.size, 2, "期待 2 件に対し " + map.size);
  assert.ok(map.has(content.buildTranslationLookupKey(item, STYLE)), "ctxfp 付きキーが無い");
  assert.ok(map.has(content.baseLookupKeyFor(item, STYLE)), "ベース別名が無い");
});

test("3. ベースキーが既存なら上書きしない", () => {
  fresh();
  const item = mkItem("ctxp1:778899001122334455667788:A:prior");
  const map = content._getState().translatedCueMap;
  const baseKey = content.baseLookupKeyFor(item, STYLE);
  map.set(baseKey, {
    orig: item.text, trans: "先行訳", speaker: null, multiSpeaker: false,
    start: item.start, end: item.end, cueId: item.cueId, contextFingerprint: ""
  });
  const sizeBefore = map.size;
  content.storeTranslationResult(item, "後から訳", STYLE);
  assert.strictEqual(map.get(baseKey).trans, "先行訳", "既存のベースキーを上書きした");
  assert.strictEqual(map.size, sizeBefore + 1, "ctxfp 付きキーだけ増えるはず");
});

test("4. 窓がズレた（suffix 関係）ctxfp でもベース別名で訳が引ける", () => {
  fresh();
  const stored = mkItem("ctxp1:778899001122334455667788:A:prior|B:prior");
  content.storeTranslationResult(stored, "クルーズに行こう", STYLE);
  const drifted = mkItem("ctxp1:778899001122334455667788:B:prior");
  assert.ok(
    !content._getState().translatedCueMap.has(content.buildTranslationLookupKey(drifted, STYLE)),
    "前提: ズレた ctxfp 付きキーは未保存のはず"
  );
  assert.strictEqual(content.hasStoredTranslation(drifted, STYLE), true, "別名が効かず未訳扱い");
  assert.strictEqual(
    content.resolveStoredTranslation(drifted, STYLE),
    "クルーズに行こう",
    "resolve が別名を引けない"
  );
});

test("5. 表示側の解決ソースは cueMap-alias と区別される", () => {
  fresh();
  const stored = mkItem("ctxp1:778899001122334455667788:A:prior|B:prior");
  content.storeTranslationResult(stored, "訳アリ", STYLE);
  const drifted = mkItem("ctxp1:778899001122334455667788:B:prior");
  assert.strictEqual(content.displayResolveSourceForItem(drifted, STYLE), "cueMap-alias");
  assert.strictEqual(content.displayResolveSourceForItem(stored, STYLE), "cueMap");
  assert.strictEqual(
    content.displayResolveSourceForItem({ ...mkItem("ctxp1:0000:Z:prior"), cueId: "unseen-0000" }, STYLE),
    "none"
  );
});

test("5b. 無関係な文脈（ズレ関係にない）は別名でも引かない ― #5 契約の維持", () => {
  fresh();
  const stored = mkItem("ctxp1:778899001122334455667788:A:prior|B:prior");
  content.storeTranslationResult(stored, "訳アリ", STYLE);
  const unrelated = mkItem("ctxp1:778899001122334455667788:Q:prior|B:prior");
  assert.strictEqual(content.resolveStoredTranslation(unrelated, STYLE), null, "別文脈の訳を流用した");
  const otherTarget = mkItem("ctxp1:9999:A:prior");
  assert.strictEqual(content.resolveStoredTranslation(otherTarget, STYLE), null, "別行の訳を流用した");
  const legacy = { ...mkItem("fp-b"), cueId: "legacy-fp-1" };
  assert.strictEqual(content.isFingerprintWindowDrift("fp-a", "fp-b"), false, "ctxp 形式以外を受理した");
});

test("5c. isFingerprintWindowDrift の判定境界", () => {
  const T = "778899001122334455667788";
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:`, `ctxp1:${T}:`), true);
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior`, `ctxp1:${T}:A:prior`), true);
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior|B:prior`, `ctxp1:${T}:B:prior`), true, "suffix を拒否した");
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior|B:prior`, `ctxp1:${T}:A:prior`), true, "prefix を拒否した");
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior|B:prior`, `ctxp1:${T}:C:prior`), false);
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior`, `ctxp2:${T}:A:prior`), false, "planRev 違いを受理した");
  assert.strictEqual(content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior`, "ctxp1:OTHER:A:prior"), false, "target 違いを受理した");
  // following は非対称: 保存側が表示側より未来文脈を多く使っている場合は流用しない（#6 契約）
  assert.strictEqual(
    content.isFingerprintWindowDrift(`ctxp1:${T}:A:following`, `ctxp1:${T}:`), false,
    "保存側の following が表示側より多いケースを受理した"
  );
  assert.strictEqual(
    content.isFingerprintWindowDrift(`ctxp1:${T}:`, `ctxp1:${T}:A:following`), true,
    "表示側が future を増やしただけ（既存契約向き）を拒否した"
  );
  assert.strictEqual(
    content.isFingerprintWindowDrift(`ctxp1:${T}:A:following|B:following`, `ctxp1:${T}:A:following`), false,
    "following の縮約を受理した（保存側が多い）"
  );
});

test("6. ctxfp 無し（context OFF 相当）は二重保存しない", () => {
  fresh();
  const item = mkItem("");
  content.storeTranslationResult(item, "一枚だけで良い", STYLE);
  assert.strictEqual(content._getState().translatedCueMap.size, 1, "別名を無駄に追加した");
});

test("7. resolve は ctxfp 付きキーを優先する（別名は受け皿）", () => {
  fresh();
  const item = mkItem("fpShared");
  content.storeTranslationResult(item, "文脈付きの訳", STYLE);
  const map = content._getState().translatedCueMap;
  map.set(content.buildTranslationLookupKey(item, STYLE), {
    orig: item.text, trans: "最新の文脈訳", speaker: null, multiSpeaker: false,
    start: item.start, end: item.end, cueId: item.cueId, contextFingerprint: "fpShared"
  });
  assert.strictEqual(content.resolveStoredTranslation(item, STYLE), "最新の文脈訳", "full が優先されていない");
});

test("8. 実測パターン（スライディング窓: 1 件落ち 1 件入り）も別名で復旧する", () => {
  fresh();
  const T = "778899001122334455667788";
  const stored = mkItem(`ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|E:following`);
  content.storeTranslationResult(stored, "スライド復旧訳", STYLE);
  const slid = mkItem(`ctxp1:${T}:B:prior|C:prior|D:prior|X:prior|E:following`);
  assert.strictEqual(content.isFingerprintWindowDrift(stored.contextFingerprint, slid.contextFingerprint), true, "スライドを拒否した");
  assert.strictEqual(content.hasStoredTranslation(slid, STYLE), true, "別名が効かない");
  assert.strictEqual(content.resolveStoredTranslation(slid, STYLE), "スライド復旧訳", "resolve が別名を引けない");
});

/**
 * C 案（2026-11-29 実装）で「following 完全一致 + prior 重複 0.5」は**受理側**へ移った
 * （実測⑮で 7 件中 6 件がこの形＝prior 窓が進んで先頭 cue が入れ替わった同じ行）。
 * よって本ケースの主張は次の 2 境界に置き換える（受理側の検証は #11 で行う）。
 *   ① following が違うなら重複 0.5 は従来どおり拒否
 *   ② 重複 0.25 は following 一致でも拒否（0.5 未満は緩めない）
 */
test("9. following 違いは重複 0.5 で拒否／重複 0.25 は following 一致でも拒否", () => {
  fresh();
  const T = "778899001122334455667788";
  const stored = mkItem(`ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|E:following`);
  content.storeTranslationResult(stored, "守りたい訳", STYLE);
  // ① following が不一致（Z vs E）＝接頭辞ですら無い → 重複 0.5 でも拒否
  const followDiff = mkItem(`ctxp1:${T}:Q:prior|R:prior|C:prior|D:prior|Z:following`);
  assert.strictEqual(
    content.isFingerprintWindowDrift(stored.contextFingerprint, followDiff.contextFingerprint),
    false,
    "following 違いの重複 0.5 を受理した"
  );
  assert.strictEqual(content.resolveStoredTranslation(followDiff, STYLE), null, "following 違いへ訳を流用した");
  // ② following は一致するが prior 重複 1/4（0.25 < 0.5）→ 拒否
  const veryFar = mkItem(`ctxp1:${T}:Q:prior|R:prior|S:prior|D:prior|E:following`);
  assert.strictEqual(
    content.isFingerprintWindowDrift(stored.contextFingerprint, veryFar.contextFingerprint),
    false,
    "重複 1/4 を受理した"
  );
  assert.strictEqual(content.resolveStoredTranslation(veryFar, STYLE), null, "重複 1/4 へ訳を流用した");
});

test("10. following が増えるだけ（表示側が広い）は従来どおり許す", () => {
  const T = "778899001122334455667788";
  assert.strictEqual(
    content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior`, `ctxp1:${T}:A:prior|E:following`), true
  );
});
/* ============================================================
 * C 案（following 完全一致のときだけ prior 0.5 を受理）の境界検証
 * 実測⑮（2026-11-29・rd6zxu The Jeffersons）の実データを使用する。
 * ========================================================== */
const T15 = "393559462437591370493536039346";
const PRIOR_STORED = [
  "3528624045284339213365199955",
  "52843392137890277983750701732",
  "39140869792823750551183942978",
  "282375055139355946242206333464",
];
const PRIOR_DISPLAY = [
  "6241529663528624041181254725",
  "3528624045284339213365199955",
  "52843392137890277983750701732",
];
const FOLLOW_15 = [
  "375913704924768403463669061695",
  "24768403463765055574206525638",
  "376505557441807481664140588366",
  "41807481664098858862370490518",
];
function fp15(prior, following, target, plan) {
  const rows = prior.map((x) => `${x}:prior`).concat(following.map((x) => `${x}:following`));
  return `${plan || "ctxp1"}:${target || T15}:${rows.join("|")}`;
}
function mkCue(fp, cueId) {
  return {
    ...mkItem(fp),
    cueId: cueId || T15,
    start: 38.49494444444444,
    end: 40.597944444444444,
  };
}

test("11. 実測⑮の形（following 完全一致＋prior 重複 0.5）を C 案で受理し別名解決する", () => {
  fresh();
  const storedFp = fp15(PRIOR_STORED, FOLLOW_15);
  const dispFp = fp15(PRIOR_DISPLAY, FOLLOW_15);
  // 前提: ⑮の実データどおり 共通 prior は 2 / denom 4 = 0.5（従来閾値 0.6 では落ちる）
  assert.strictEqual(content.isFingerprintWindowDrift(storedFp, dispFp), true, "⑮実データを拒否した");
  const stored = mkCue(storedFp);
  content.storeTranslationResult(stored, "ドノヴァン家の古家を買ったぞ。", STYLE);
  const disp = mkCue(dispFp);
  assert.ok(
    !content._getState().translatedCueMap.has(content.buildTranslationLookupKey(disp, STYLE)),
    "前提: ctxfp 付きキーは未保存のはず"
  );
  assert.strictEqual(content.hasStoredTranslation(disp, STYLE), true, "別名が効かず未訳扱い");
  assert.strictEqual(
    content.resolveStoredTranslation(disp, STYLE),
    "ドノヴァン家の古家を買ったぞ。",
    "resolve が別名を引けない"
  );
  assert.strictEqual(content.displayResolveSourceForItem(disp, STYLE), "cueMap-alias");
});

test("12. following が保存側の接頭辞で**完全一致でない**場合は prior 0.5 を依然として拒否する", () => {
  fresh();
  const T = "778899001122334455667788";
  const stored = mkItem(`ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|E:following`);
  content.storeTranslationResult(stored, "守りたい訳", STYLE);
  // 表示側 following は [E,F]（保存側 [E] は接頭辞＝gate4 は通るが同値ではない）
  const wider = mkItem(`ctxp1:${T}:C:prior|D:prior|Q:prior|R:prior|E:following|F:following`);
  assert.strictEqual(
    content.isFingerprintWindowDrift(stored.contextFingerprint, wider.contextFingerprint),
    false,
    "following 非同値（0.5）を受理した"
  );
  assert.strictEqual(content.resolveStoredTranslation(wider, STYLE), null, "following 非同値へ訳を流用した");
});

test("13. prior 完全一致でも following が違えば拒否する（⑮の残り 1 件＝driftBlockedByFollowing）", () => {
  const T = "778899001122334455667788";
  const s = `ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|E:following`;
  const d = `ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|Z:following`;
  assert.strictEqual(content.isFingerprintWindowDrift(s, d), false, "following 違いを受理した");
  // 保存側がより未来を見ている場合（縮約）も従来どおり拒否
  const d2 = `ctxp1:${T}:A:prior|B:prior|C:prior|D:prior`;
  assert.strictEqual(content.isFingerprintWindowDrift(s.replace(`E:following`, `E:following|F:following`), d2), false, "following 縮約を受理した");
});

test("14. prior 共通部分の順序矛盾は following 同値でも拒否する", () => {
  const T = "778899001122334455667788";
  const s = `ctxp1:${T}:A:prior|B:prior|C:prior|D:prior|E:following`;
  const d = `ctxp1:${T}:B:prior|A:prior|C:prior|X:prior|E:following`;
  // 共通 3/4 = 0.75（閾値は通る）だが A/B の並びが逆 → 別文脈として拒否
  assert.strictEqual(content.isFingerprintWindowDrift(s, d), false, "順序矛盾を受理した");
});

test("15. ⑮実データでも planRev / target 違いと ctxp 以外は拒否する", () => {
  const storedFp = fp15(PRIOR_STORED, FOLLOW_15);
  const dispFp = fp15(PRIOR_DISPLAY, FOLLOW_15);
  assert.strictEqual(content.isFingerprintWindowDrift(storedFp, dispFp), true, "前提が崩れた");
  assert.strictEqual(
    content.isFingerprintWindowDrift(storedFp, fp15(PRIOR_DISPLAY, FOLLOW_15, null, "ctxp2")),
    false,
    "planRev 違いを受理した"
  );
  assert.strictEqual(
    content.isFingerprintWindowDrift(storedFp, fp15(PRIOR_DISPLAY, FOLLOW_15, "99999")),
    false,
    "target 違いを受理した"
  );
  assert.strictEqual(content.isFingerprintWindowDrift("fp-a", "fp-b"), false, "ctxp 形式以外を受理した");
  // following が両側空（future 窓なし）は 0.5 へ緩めない＝従来閾値 0.6 のまま
  const T = "778899001122334455667788";
  assert.strictEqual(
    content.isFingerprintWindowDrift(`ctxp1:${T}:A:prior|B:prior|C:prior|D:prior`, `ctxp1:${T}:C:prior|D:prior|Q:prior|R:prior`),
    false,
    "following 空で 0.5 を受理した"
  );
});

console.log(`\n${passed} tests passed.`);
process.exit(0);