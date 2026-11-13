/**
 * 字幕表示：改行保持と話者切り替え時のみ「- 」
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

function cue(id, text, start, end, voice) {
  return { id, text, startTime: start, endTime: end, voice: voice || null };
}

function track(cues) {
  return { mode: "hidden", cues, activeCues: null };
}

function videoAt(t, tracks) {
  return { currentTime: t, textTracks: tracks, length: tracks.length };
}

console.log("=== South Park AI Translate Mod - Utterance Format Test Suite ===\n");

test("1. 同一話者の2行字幕にはハイフンを付けない", () => {
  const raw = "Stan, you know it's almost\nValentine's Day.";
  const utter = content.cueUtteranceInfo(raw);
  assert.strictEqual(utter.multiLine, true);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch(raw, utter), false);
  const ja = "スタン、あのね。\nもうすぐバレンタインでしょ。";
  const shown = content.formatUtteranceDisplay(ja, false);
  assert.strictEqual(shown, ja);
  content._resetState();
  content._setState({ userSettings: { style: "kotera", mask_kenny_mumble: false } });
  const meta = content.cueLineMeta(cue("w", raw, 0, 2));
  assert.strictEqual(meta.speakerSwitchCue, false);
  const map = new Map([[content.buildTranslationLookupKey(meta, "kotera"), ja]]);
  const items = content.buildSubtitleDisplayItems(
    videoAt(1, [track([cue("w", raw, 0, 2)])]),
    map
  );
  assert.strictEqual(items[0].orig, "Stan, you know it's almost\nValentine's Day.");
  assert.strictEqual(items[0].trans, ja);
  assert.ok(!items[0].trans.startsWith("- "));
});

test("2. 明示的な複数話者は「- 」と改行", () => {
  const raw = "- Hey, Stan.\n- What's wrong?";
  const utter = content.cueUtteranceInfo(raw);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch(raw, utter), true);
  const shown = content.formatUtteranceDisplay("ねえ、スタン。\nどうしたの？", true);
  assert.strictEqual(shown, "- ねえ、スタン。\n- どうしたの？");
  content._resetState();
  content._setState({ userSettings: { style: "kotera", mask_kenny_mumble: false } });
  const meta = content.cueLineMeta(cue("x", raw, 0, 2));
  assert.strictEqual(meta.speakerSwitchCue, true);
  assert.strictEqual(meta.multiSpeaker, true);
  const ja = "ねえ、スタン。\nどうしたの？";
  const map = new Map([[content.buildTranslationLookupKey(meta, "kotera"), ja]]);
  const items = content.buildSubtitleDisplayItems(
    videoAt(1, [track([cue("x", raw, 0, 2)])]),
    map
  );
  assert.strictEqual(items[0].orig, "- Hey, Stan.\n- What's wrong?");
  assert.strictEqual(items[0].trans, shown);
});

test("3. 改行だけでは複数話者扱いにしない", () => {
  const raw = "Kenny\nStan";
  const utter = content.cueUtteranceInfo(raw);
  assert.strictEqual(utter.multiLine, true);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch(raw, utter), false);
  const fmt = content.formatUtteranceDisplay("ケニー\nスタン", false);
  assert.strictEqual(fmt, "ケニー\nスタン");
  assert.ok(!fmt.includes("\n- "));
});

test("4. 複数 v タグで話者切り替えを確認", () => {
  const raw = "<v Wendy>Hi.\n<v Stan>Yeah.";
  const utter = content.cueUtteranceInfo(raw);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch(raw, utter), true);
});

test("5. 単独・1行にはハイフンなし", () => {
  const meta = content.cueLineMeta(cue("s", "Just one line.", 0, 1));
  assert.strictEqual(meta.speakerSwitchCue, false);
  assert.strictEqual(content.formatUtteranceDisplay("ただの一行", false), "ただの一行");
});

test("6. 単語内ハイフン・文中ダッシュは変更しない", () => {
  const single = content.formatUtteranceDisplay("well-known — maybe -5", false);
  assert.strictEqual(single, "well-known — maybe -5");
});

test("7. 行頭ダッシュ行だけ話者切り替え整形（全行が区切り記号）", () => {
  const out = content.formatUtteranceDisplay("— あ\n－ い", true);
  assert.strictEqual(out, "- あ\n- い");
  const plain = content.formatUtteranceDisplay("あ\nい", false);
  assert.strictEqual(plain, "あ\nい");
});

test("8. HTMLエスケープと改行", () => {
  const esc = content.escapeHtml("a\n<b>");
  assert.strictEqual(esc, "a\n&lt;b&gt;");
});

test("9. ハイフン1つ（U+002D）だけは表示用テキストを空にする", () => {
  assert.strictEqual(content.formatUtteranceDisplay("-", false), "");
  assert.strictEqual(content.formatUtteranceDisplay(" - ", false), "");
  assert.ok(content.isSubtitleDisplayTextEmpty("-"));
  assert.ok(content.isSubtitleDisplayTextEmpty(" \n-\n "));
});

test("10. 空行相当から行頭「- 」を生成しない", () => {
  assert.strictEqual(content.normalizeUtteranceLinePrefix("-"), "");
  assert.strictEqual(content.normalizeUtteranceLinePrefix("—"), "");
  assert.strictEqual(content.formatUtteranceDisplay("-\n", true), "");
});

test("11. ハイフンだけの行と本文行の混在は本文を残す", () => {
  const out = content.formatUtteranceDisplay("-\nどうした？", true);
  assert.strictEqual(out, "どうした？");
  assert.ok(!content.isSubtitleDisplayTextEmpty(out));
  assert.strictEqual(
    content.formatUtteranceDisplay("-\n- どうした？", true),
    "- どうした？"
  );
});

test("12. 文末言いかけのダッシュは維持", () => {
  const line = "カイルのじゃない——";
  assert.ok(!content.isLineSubtitleDecorativeOnly(line));
  assert.strictEqual(content.formatUtteranceDisplay(line, false), line);
});

test("13. br 改行は保持、ハイフンは付けない", () => {
  const plain = content.stripCueMarkupPreserveBreaks("Line1<br>Line2");
  const info = content.analyzeUtteranceLines(plain);
  assert.strictEqual(info.multiLine, true);
  assert.strictEqual(content.cueHasConfirmedSpeakerSwitch("Line1<br>Line2", info), false);
});

console.log(`\nResult: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
