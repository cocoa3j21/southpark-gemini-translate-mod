/**
 * S1E11 診断ログ条件の本体検証（ブラウザ外）。
 */

const assert = require("assert");
const content = require("../content.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log("=== South Park AI Translate Mod - Diag Target Test Suite ===\n");

const path = content.DIAG_TARGET_PATH;
const cruise = content.DIAG_TARGET_ORIG;
const wendyPrefix = "Stan, you know";

test("1. 対象は指定エピソードと原文／時刻窓だけ", () => {
  assert.strictEqual(content.matchesDiagTarget(cruise, path), true);
  assert.strictEqual(content.matchesDiagTarget(cruise, "/episodes/other"), false);
  assert.strictEqual(content.matchesDiagTarget("Other line.", path), false);
  assert.strictEqual(
    content.matchesDiagTarget(wendyPrefix, path, 35.2),
    true
  );
  assert.strictEqual(
    content.matchesDiagTarget("I know.", path, 35.2),
    false
  );
  assert.strictEqual(
    content.matchesDiagTarget(wendyPrefix, path, 50),
    false
  );
});

test("2. pending と resolved で別キーになる", () => {
  assert.strictEqual(content.diagLogPhase(false), "pending");
  assert.strictEqual(content.diagLogPhase(true), "resolved");
  assert.notStrictEqual(
    content.diagLogKey(cruise, "pending"),
    content.diagLogKey(cruise, "resolved")
  );
});

test("3. 原文1件につき pending / resolved をそれぞれ1回まで", () => {
  const logged = new Set();
  const pendingKey = content.diagLogKey(cruise, "pending");
  const resolvedKey = content.diagLogKey(cruise, "resolved");
  assert.ok(!logged.has(pendingKey));
  logged.add(pendingKey);
  assert.ok(logged.has(pendingKey));
  assert.ok(!logged.has(resolvedKey));
  logged.add(resolvedKey);
  assert.ok(logged.has(resolvedKey));
});

test("4. 対象原文を含むバッチだけ診断メタを要求する", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: false });
  global.location = { pathname: path };
  const onCruise = [{ text: cruise, speaker: null, cueId: null }];
  const onWendy = [{ text: wendyPrefix, speaker: null, cueId: null, start: 35, end: 37 }];
  const otherLine = [{ text: "Hello.", speaker: null, cueId: null }];
  assert.strictEqual(content.batchNeedsDiagMeta(onCruise), true);
  assert.strictEqual(content.batchNeedsDiagMeta(onWendy), true);
  assert.strictEqual(content.batchNeedsDiagMeta(otherLine), false);
  content.applyDiagStorageFlag({ sp_diag: true });
  assert.strictEqual(content.batchNeedsDiagMeta(otherLine), true);
});

test("5. 診断OFFでも対象原文だけキャプチャ対象", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: false });
  global.location = { pathname: path };
  assert.strictEqual(content.isDiagCaptureItem({ text: cruise, speaker: null }), true);
  assert.strictEqual(
    content.isDiagCaptureItem({ text: wendyPrefix, speaker: null, start: 35.1 }),
    true
  );
  assert.strictEqual(content.isDiagCaptureItem({ text: "Hello.", speaker: null }), false);
});

test("6. 診断対象は S1E11 固定 cue のみ", () => {
  assert.strictEqual(content.DIAG_TARGET_SPECS.length, 3);
  const ids = content.DIAG_TARGET_SPECS.map((s) => s.id);
  assert.ok(ids.includes("s1e11-wendy-stan-you-know"));
  assert.ok(ids.includes("s1e11-cruise"));
  assert.ok(ids.includes("s1e11-miss-ellen-all-right"));
  assert.ok(
    content.matchesDiagTarget("So you're all right?", path, 151)
  );
  assert.ok(content.isDiagCaptureItem({ text: "So you're all right?", speaker: null, start: 151 }));
});

test("7. paste 確定 cue: resolve 分類（キーに start/end を含む）", () => {
  content._resetState();
  const cueId = "10126538807410770053955734250";
  const meta = {
    cueId,
    text: "- Ohh, it's on, right.",
    speaker: null,
    multiSpeaker: false,
    start: 435.2,
    end: 439.1
  };
  assert.strictEqual(content.explainTranslationResolve(meta, "kotera").outcome, "no_entry");
  content.storeTranslationResult(meta, "訳テスト", "kotera");
  const hit = content.explainTranslationResolve(meta, "kotera");
  assert.strictEqual(hit.outcome, "hit");
  assert.ok(hit.trans.length > 0);
  const noTimes = { ...meta, start: null, end: null };
  const miss = content.explainTranslationResolve(noTimes, "kotera");
  assert.strictEqual(miss.outcome, "no_entry");
  assert.ok(miss.lookupKey.includes("u"));
  assert.ok(miss.sameCueIdInMemory > 0);
  assert.strictEqual(miss.altKeyOutcome, "hit_alt_key");
});

test("8. [render] storageKey 省略経路は u を含み得るが resolve は数値時刻", () => {
  content._resetState();
  const meta = {
    cueId: "10126538807410770053955734250",
    text: "Ohh",
    speaker: null,
    multiSpeaker: false,
    start: 1,
    end: 2
  };
  const full = content.lookupKeySnapshot(meta, "simple");
  const loose = content.lookupKeySnapshot({ ...meta, start: null, end: null }, "simple");
  assert.notStrictEqual(full, loose);
  assert.ok(loose.includes("u"));
});

console.log(`\n=== Test Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
