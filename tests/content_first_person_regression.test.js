/**
 * 一人称回帰例 S1E11（present the best）— 話者メタ伝搬・中立指示・後処理非介入。
 * 有料 API・実モデル再翻訳は行わない。
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (_msg, callback) => {
      const res = { success: true, translations: [] };
      if (typeof callback === "function") callback(res);
      return Promise.resolve(res);
    }
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {}
    },
    onChanged: { addListener: () => {} }
  }
};

const content = require("../content.js");
const bg = require("../background.js");
const regression = require("../regression_first_person_sightings.js");

const SIGHTING_ID = "s1e11-stan-present-best";
const ORIG = "See? She liked my present the best!";
const BAD_SHOWN = "ほらね？あたしのプレゼントが一番だってさ！";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log("=== South Park AI Translate Mod - First Person Regression (S1E11) ===\n");

test("1. 回帰例が記録されている（API未再実行フラグ付き）", () => {
  const row = regression.getFirstPersonRegressionSighting(SIGHTING_ID);
  assert.ok(row);
  assert.strictEqual(row.episodeTitle, "Tom's Rhinoplasty");
  assert.strictEqual(row.seasonEpisode, "S1E11");
  assert.strictEqual(row.origExact[0], ORIG);
  assert.strictEqual(row.observedBadTranslation, BAD_SHOWN);
  assert.strictEqual(row.modelReverifyStatus, "not_run");
  assert.strictEqual(row.apiCallsForThisRecord, false);
  assert.ok(regression.origMatchesRegressionSighting(ORIG, SIGHTING_ID));
  assert.ok(row.displayConflictNote.includes("表示競合"));
});

test("2. 原文だけでは話者を確定しない（my / I でも null）", () => {
  assert.strictEqual(content.extractSpeaker(ORIG, null), null);
  assert.strictEqual(content.extractSpeaker(ORIG, undefined), null);
  assert.strictEqual(content.extractSpeaker("See? She liked my present the best!", ""), null);
});

test("3. cueLineMeta（タグ・voice なし）では speaker null", () => {
  const meta = content.cueLineMeta({
    id: "reg-present-best",
    text: ORIG,
    startTime: 0,
    endTime: 5
  });
  assert.strictEqual(meta.speaker, null);
  assert.strictEqual(meta.text, ORIG);
});

test("4. 話者メタあり（voice=Stan）のときだけ Stan を渡す（本文推論ではない）", () => {
  const meta = content.cueLineMeta({
    id: "reg-present-best-voice",
    text: ORIG,
    voice: "Stan",
    startTime: 0,
    endTime: 5
  });
  assert.strictEqual(meta.speaker, "Stan");
  const lineMeta = content.lineMetaForTranslation(meta);
  assert.strictEqual(lineMeta.speaker, "Stan");
  assert.strictEqual(
    content.textForTranslation(meta, "kotera"),
    "[Stan] " + ORIG
  );
});

test("5. 話者不明行のプロンプトは中立（あたしプロファイルを当てない）", () => {
  const prompt = bg.buildTranslationPrompt(
    bg.KOTERA_PURPOSE,
    [ORIG],
    [{ id: "reg-present-best", speaker: null }],
    true,
    false
  );
  const aligned = bg.alignLineMeta([ORIG], [{ id: "reg-present-best", speaker: null }])[0];
  assert.strictEqual(aligned.speaker, null);
  assert.strictEqual(aligned.priority, "neutral");
  assert.strictEqual(aligned.firstPerson, null);
  assert.ok(prompt.includes("firstPerson=省略"));
  assert.ok(prompt.includes(bg.NEUTRAL_LINE_NOTE));
  assert.ok(!prompt.includes("firstPerson=あたし"));
  assert.ok(!prompt.includes("speaker=Wendy"));
});

test("6. 確認済み Stan 行だけオレ（ウェンディのあたしと混同しない）", () => {
  const aligned = bg.alignLineMeta(
    [ORIG],
    [{ id: "reg-stan-voice", speaker: "Stan" }]
  )[0];
  assert.strictEqual(aligned.speaker, "Stan");
  assert.strictEqual(aligned.firstPerson, "オレ");
  const wendyAligned = bg.alignLineMeta(
    ["Hi."],
    [{ id: "w", speaker: "Wendy" }]
  )[0];
  assert.strictEqual(wendyAligned.firstPerson, "あたし");
  assert.notStrictEqual(aligned.firstPerson, wendyAligned.firstPerson);
});

test("7. 後処理は話者不明・Stan の「あたし」を一人称補正しない", () => {
  assert.strictEqual(
    content.applyCharacterPostprocess(BAD_SHOWN, null, { style: "kotera", maskKenny: false }),
    BAD_SHOWN
  );
  const stanFixed = content.applyCharacterPostprocess(BAD_SHOWN, "Stan", {
    style: "kotera",
    maskKenny: false
  });
  assert.strictEqual(stanFixed, BAD_SHOWN);
});

test("8. 翻訳要求ペイロード（話者不明・プレフィックスなし）", () => {
  const item = content.cueLineMeta({ id: "x", text: ORIG });
  assert.strictEqual(content.textForTranslation(item, "kotera"), ORIG);
  const meta = content.lineMetaForTranslation(item);
  assert.strictEqual(meta.id, "x");
  assert.strictEqual(meta.speaker, null);
  assert.strictEqual(meta.speakerSource, null);
  assert.strictEqual(meta.multiSpeaker, false);
  assert.strictEqual(meta.requestId, null);
});

test("9. この1文の固定置換ハードコードは存在しない", () => {
  const fs = require("fs");
  const path = require("path");
  const root = path.join(__dirname, "..");
  const targets = ["content.js", "background.js"];
  for (const file of targets) {
    const body = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(!body.includes("present the best"), `${file} に固定置換なし`);
    assert.ok(!body.includes("あたしのプレゼントが一番"), `${file} に固定訳なし`);
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
