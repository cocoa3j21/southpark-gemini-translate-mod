/**
 * 角括弧話者・複数話者・キャッシュキー（REV 6）。
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (msg, cb) => {
      const meta = Array.isArray(msg.lineMeta) ? msg.lineMeta : [];
      const res = {
        success: true,
        translationsKeyed: meta.map((m, i) => ({
          id: m.requestId,
          text: (msg.texts && msg.texts[i]) || ""
        }))
      };
      if (cb) cb(res);
      return Promise.resolve(res);
    }
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const content = require("../content.js");
const bg = require("../background.js");
const spBracket = require("../bracket_speaker.js");
const spLookup = require("../translation_lookup_key.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(e);
  }
}

console.log("=== Speaker Bracket + MultiSpeaker + Cache Keys ===\n");

test("1. [Kyle] 先頭ラベル → Kyle / bracket_label", () => {
  const meta = content.extractSpeakerMeta("[Kyle] Stop kissing ass,\nCartman!", null);
  assert.strictEqual(meta.speaker, "Kyle");
  assert.strictEqual(meta.speakerSource, "bracket_label");
});

test("2. [Mr. Garrison] → Garrison 正規化", () => {
  const meta = content.extractSpeakerMeta("[Mr. Garrison] Hmm.", null);
  assert.strictEqual(meta.speaker, "Garrison");
  assert.strictEqual(meta.speakerSource, "bracket_label");
});

test("3. [Tom] はプロファイル外だが話者名は記録", () => {
  const meta = content.extractSpeakerMeta("[Tom] We could go", null);
  assert.strictEqual(meta.speaker, "Tom");
  const profile = bg.resolveSpeechProfile("Tom");
  assert.strictEqual(profile.priority, "neutral");
});

test("4. [Kenny chuckles] / [gasps] は話者にしない", () => {
  assert.strictEqual(content.extractSpeakerMeta("[Kenny chuckles]", null).speaker, null);
  assert.strictEqual(content.extractSpeakerMeta("[gasps] Stan?", null).speaker, null);
});

test("5. Stan, you know は話者にしない", () => {
  assert.strictEqual(content.extractSpeaker("Stan, you know", null), null);
});

test("6. cue途中 [Kyle] は先頭のみ有効", () => {
  assert.strictEqual(
    content.extractSpeakerMeta("Hello\n[Kyle] there", null).speaker,
    null
  );
});

test("7. <v> と角括弧が矛盾 → null", () => {
  const meta = content.extractSpeakerMeta("<v Stan>Hi", "Kyle");
  assert.strictEqual(meta.speaker, null);
  const meta2 = content.extractSpeakerMeta("<v Kyle>Hi", null);
  assert.strictEqual(meta2.speaker, "Kyle");
});

test("8. 複数話者 cue は speaker null / multiSpeaker", () => {
  const raw = "-You are Eric Cartman?\n-Yes, ma'am!";
  const line = content.cueLineMeta({ text: raw, id: "d1" });
  assert.strictEqual(line.multiSpeaker, true);
  assert.strictEqual(line.speaker, null);
  const aligned = bg.alignLineMeta(["line"], [{
    id: "d1",
    speaker: null,
    multiSpeaker: true
  }])[0];
  assert.strictEqual(aligned.priority, "neutral");
  assert.ok(aligned.explicit.includes("複数話者"));
});

test("9. 同じ原文・話者条件違いは再利用しない", () => {
  const text = "Same line.";
  const a = { text, speaker: "Kyle", multiSpeaker: false, cueId: null };
  const b = { text, speaker: null, multiSpeaker: false, cueId: null };
  content.storeTranslationResult(a, "訳A", "kotera");
  assert.strictEqual(content.resolveStoredTranslation(b, "kotera"), null);
  assert.strictEqual(content.resolveStoredTranslation(a, "kotera"), "訳A");
});

test("10. 同じ条件なら再利用", () => {
  content._resetState();
  const item = { text: "Line X", speaker: "Kyle", multiSpeaker: false, cueId: "c1" };
  content.storeTranslationResult(item, "訳X", "kotera");
  assert.strictEqual(content.hasStoredTranslation(item, "kotera"), true);
  const key = content.buildTranslationLookupKey(item, "kotera");
  assert.strictEqual(content.translationInflightKey(item, "kotera"), key);
});

test("11. simple cueId + メタ不一致はヒットしない", () => {
  content._resetState();
  const item = { text: "Hi", speaker: "Kyle", multiSpeaker: false, cueId: "id1" };
  content.storeTranslationResult(item, "訳", "simple");
  const other = { text: "Hi", speaker: null, multiSpeaker: false, cueId: "id1" };
  assert.strictEqual(content.hasStoredTranslation(other, "simple"), false);
  assert.strictEqual(content.resolveStoredTranslation(other, "simple"), null);
});

test("12. 正規表現エスケープ（Mr. Garrison）", () => {
  const re = spBracket.bracketLabelRegex();
  assert.ok(re.test("[Mr. Garrison] Hi"));
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
assert.strictEqual(content.TRANSLATION_REVISION, 11);
process.exit(failed > 0 ? 1 : 0);
