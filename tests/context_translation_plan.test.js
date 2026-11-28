/**
 * 文脈翻訳プラン（オフライン）。上限・fingerprint の単体検証。
 */

const assert = require("assert");
const plan = require("../context_translation_plan.js");
// corpus は実字幕データ由来で再配布不可のため意図的に git 管理外（local-analysis/ は .gitignore）。
// 存在しない環境（fresh clone / CI）では corpus 依存の 2 ケースだけスキップし、
// plan ロジック本体の検証は必ず走るようにする。
let corpus = null;
try {
  corpus = require("../local-analysis/context_eval_corpus_s1e11.json");
} catch (e) {
  console.log("[SKIP] context_eval_corpus が無い環境のため corpus 依存の検証はスキップします");
}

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

console.log("=== Context Translation Plan (offline) ===\n");

const sampleCues = [
  { id: "a", start: 10, end: 12, text: "Part one" },
  { id: "b", start: 12, end: 14, text: "Part two target" },
  { id: "c", start: 14, end: 16, text: "Part three" }
];

test("1. 出力契約は target cueId 単位", () => {
  const packet = plan.buildContextPacket(sampleCues[1], sampleCues);
  assert.strictEqual(packet.target.cueId, "b");
  assert.strictEqual(packet.outputContract.unit, "target_cue_id");
  assert.strictEqual(packet.outputContract.emitOnlyTargetIds, true);
});

test("2. 文脈件数・文字数上限", () => {
  const many = [];
  for (let i = 0; i < 10; i++) {
    many.push({ id: String(i), start: i * 2, end: i * 2 + 1, text: "x".repeat(80) });
  }
  const target = many[5];
  const packet = plan.buildContextPacket(target, many, { maxContextCues: 2, maxContextChars: 200 });
  assert.ok(packet.context.length <= 4);
  assert.ok(plan.contextTextLength(packet.context) <= 200);
});

test("3. 未取得の遠い後続は含めない", () => {
  const cues = [
    { id: "t", start: 100, end: 102, text: "Target" },
    { id: "far", start: 200, end: 202, text: "Too far" }
  ];
  const packet = plan.buildContextPacket(cues[0], cues, { maxLookaheadSec: 12 });
  assert.ok(!packet.context.some((row) => row.cueId === "far"));
});

test("4. fingerprint は文脈窓ごとに変わる", () => {
  const p1 = plan.buildContextPacket(sampleCues[1], sampleCues);
  const p2 = plan.buildContextPacket(sampleCues[2], sampleCues);
  assert.notStrictEqual(
    plan.buildContextCacheFingerprint(p1),
    plan.buildContextCacheFingerprint(p2)
  );
});

test("5. 評価コーパス tuning / holdout が分離", () => {
  if (!corpus) {
    console.log("  [SKIP] 5. 評価コーパス（ファイル非同行）");
    return;
  }
  const tuningIds = new Set(corpus.tuning.map((row) => row.targetCueId));
  for (const row of corpus.holdout) {
    assert.ok(!tuningIds.has(row.targetCueId), `holdout ${row.targetCueId} overlaps tuning`);
  }
  assert.ok(corpus.tuning.length >= 5);
  assert.ok(corpus.holdout.length >= 2);
});

test("6a. following 接頭辞再利用判定", () => {
  const display = "ctxp1:t:p1:prior|f1:following|f2:following|f3:following";
  const storedOk = "ctxp1:t:p1:prior|f1:following";
  const storedBadOrder = "ctxp1:t:p1:prior|f2:following";
  assert.ok(plan.followingPrefixContextReuseMatch(display, storedOk).ok);
  assert.strictEqual(
    plan.followingPrefixContextReuseMatch(display, storedBadOrder).reason,
    "following_not_prefix"
  );
  assert.strictEqual(
    plan.followingPrefixContextReuseMatch(storedOk, display).reason,
    "stored_more_following"
  );
});

test("6. コーパスカテゴリに必須軸が含まれる", () => {
  if (!corpus) {
    console.log("  [SKIP] 6. コーパスカテゴリ（ファイル非同行）");
    return;
  }
  const cats = new Set(corpus.tuning.map((r) => r.category));
  for (const need of ["sentence_span", "multi_speaker_dash", "slang", "unknown_speaker"]) {
    assert.ok(cats.has(need), `missing tuning category ${need}`);
  }
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
