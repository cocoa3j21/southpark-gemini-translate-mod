/**
 * SAFETY 最小マスキングの回帰固定。
 * 目的は「既存4語の挙動不変」と「語彙外の文でも mask_not_applicable に落ちない」こと。
 * applySafetyMinimalMask は SAFETY ブロック後の再送専用（background.js の
 * recoverGeminiChunkAfterContentBlock）なので、通常送信の原文には一切影響しない。
 */
const assert = require("assert");
const rec = require("../gemini_safety_recovery.js");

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

const B = "●";

console.log("=== gemini safety mask rules ===\n");

test("1. 既存4語の挙動は不変", () => {
  assert.strictEqual(rec.applySafetyMinimalMask("You retard"), `You r${B.repeat(5)}`);
  assert.strictEqual(rec.applySafetyMinimalMask("those retards"), `those r${B.repeat(5)}s`);
  assert.strictEqual(rec.applySafetyMinimalMask("a fag"), `a f${B.repeat(2)}`);
  assert.strictEqual(rec.applySafetyMinimalMask("hey pecker-face"), `hey p${B.repeat(5)}-face`);
});

test("2. 追加語彙がマスクされる（旧実装では無変更だった語）", () => {
  for (const w of ["faggot", "nigger", "cunt", "whore", "slut", "bitch", "asshole", "motherfucker", "retarded"]) {
    const out = rec.applySafetyMinimalMask(`say ${w} now`);
    assert.notStrictEqual(out, `say ${w} now`, w + " が未変化");
    assert.ok(!new RegExp(`\\b${w}\\b`, "i").test(out), w + " が残存");
    assert.ok(out.includes("now"), "周辺語は保持すべき");
  }
});

test("3. 語彙外の文でも必ず変化する（mask_not_applicable の抑制）", () => {
  const src = "Seriously, that kind of behaviour is unacceptable here";
  const out = rec.applySafetyMinimalMask(src);
  assert.notStrictEqual(out, src, "語彙外でも何かがマスクされるはず");
  assert.strictEqual((out.match(/●+/g) || []).length, 1, "マスクは1語分のみ");
  assert.ok(out.includes("Seriously") && out.includes("behaviour") && out.includes("here"), "周辺語は保持");
});

test("4. 最長語が選ばれ、他の語は壊さない", () => {
  const src = "the small cat DESTROYED everything";
  const out = rec.applySafetyMinimalMask(src);
  assert.ok(!out.includes("everything"), "最長語 everything がマスクされる");
  assert.ok(out.includes("DESTROYED") && out.includes("small") && out.includes("cat"), "他語は保持");
  assert.strictEqual((out.match(/●+/g) || []).length, 1, "マスクは1語分のみ");
});

test("5. 異常入力でも例外を出さない", () => {
  assert.strictEqual(rec.applySafetyMinimalMask(""), "");
  assert.strictEqual(rec.applySafetyMinimalMask(null), "");
  assert.strictEqual(rec.applySafetyMinimalMask(undefined), "");
  assert.strictEqual(typeof rec.applySafetyMinimalMask(123), "string");
});

test("6. マスク対象が無い文は変化させない（過剰介入の防止）", () => {
  assert.strictEqual(rec.applySafetyMinimalMask("??? 12345 !!!"), "??? 12345 !!!");
  assert.strictEqual(rec.applySafetyMinimalMask("Hi there"), "Hi there");
});

test("7. applySafetyFallbackMask は単体でも最長語をマスクする", () => {
  const src = "a bb ccc dddd eeeeeffffff";
  const out = rec.applySafetyFallbackMask(src);
  assert.strictEqual((out.match(/●+/g) || []).length, 1, "マスクは1語分");
  assert.strictEqual((out.match(/●/g) || []).length, 10, "11字語なので先頭1字＋●10");
  assert.ok(out.startsWith("a bb ccc dddd e"), "先頭語はそのまま");
});

test("8. 公開シンボルが揃っている", () => {
  for (const k of ["applySafetyMinimalMask", "applySafetyFallbackMask", "pickHarassmentHateFromRatings"]) {
    assert.strictEqual(typeof rec[k], "function", k + " が無い");
  }
  assert.ok(Array.isArray(rec.SAFETY_MINIMAL_MASK_RULES) && rec.SAFETY_MINIMAL_MASK_RULES.length === 4, "既存ルールは4件のまま");
  assert.ok(Array.isArray(rec.SAFETY_EXTRA_MASK_RULES) && rec.SAFETY_EXTRA_MASK_RULES.length > 0, "追加ルールが無い");
});

test("9. HATE/HARASSMENT の rating 抽出は不変", () => {
  const r = rec.pickHarassmentHateFromRatings([
    { category: "HARM_CATEGORY_HARASSMENT", probability: "HIGH" },
    { category: "HARM_CATEGORY_HATE_SPEECH", probability: "MEDIUM" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH" }
  ]);
  assert.strictEqual(r.harassment, "HIGH");
  assert.strictEqual(r.hateSpeech, "MEDIUM");
});

console.log(`\n${passed} tests passed.`);
