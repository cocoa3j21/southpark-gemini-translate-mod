/**
 * 発声説明の表示ローカライズ（API・キャッシュ非接触）
 */

const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

global.document = {
  createElement: () => {
    const el = { innerHTML: "" };
    Object.defineProperty(el, "textContent", {
      set(v) { el.innerHTML = String(v); },
      get() { return el.innerHTML; }
    });
    return el;
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  fullscreenElement: null,
  body: { appendChild: () => {} }
};

const vocal = require("../vocal_stage_display.js");
const content = require("../content.js");

function cue(id, text, start, end, voice) {
  return { id, text, startTime: start, endTime: end, voice: voice || null };
}

function track(cues) {
  return { mode: "hidden", cues, activeCues: null };
}

function videoAt(t, tracks) {
  return { currentTime: t, textTracks: tracks, length: tracks.length };
}

let passed = 0;

function test(name, fn) {
  try {
    vocal.resetNameMapForTests();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

console.log("=== Vocal Stage Display ===\n");

test("1. 発声説明だけの cue", () => {
  assert.strictEqual(
    vocal.localizeVocalStageBracketsInText("[Kenny mumbles]"),
    "[ケニーのもごもご声]"
  );
});

test("2. 発声説明＋別行の台詞", () => {
  const raw = "-[Kenny mumbles]\n-That's right.";
  const out = content.applyDisplayVocalStageLocalization(raw);
  assert.ok(out.includes("[ケニーのもごもご声]"));
  assert.ok(out.includes("That's right"));
});

test("3. Kenny の通常台詞（確定話者）はマスク経路・括弧変換しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", mask_kenny_mumble: true, display_mode: "japanese_only" }
  });
  const meta = content.cueLineMeta(cue("k", "I said hi", 0, 2, "Kenny"));
  assert.strictEqual(meta.speaker, "Kenny");
  const shown = content.applyCharacterPostprocess("やあ", meta.speaker, { maskKenny: true, style: "kotera" });
  assert.strictEqual(shown, "(もごもご…)");
});

test("4. 未知の説明は原文維持", () => {
  const unk = "[Alien beacon hums]";
  assert.strictEqual(vocal.localizeVocalStageBracketsInText(unk), unk);
});

test("5. muffled speech 単独", () => {
  assert.strictEqual(
    vocal.localizeVocalStageBracketsInText("[muffled speech]"),
    "[くぐもった声]"
  );
});

test("6. chuckles 定型", () => {
  assert.strictEqual(
    vocal.localizeVocalStageBracketsInText("[Kenny chuckles]"),
    "[ケニーがくすくす笑う]"
  );
});

test("7. buildSubtitleDisplayItems：未翻訳でも表示用 orig が日本語化", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "simple", mask_kenny_mumble: false, display_mode: "japanese_only" }
  });
  const raw = "-[Kenny mumbles]\n-That's right.";
  const items = content.buildSubtitleDisplayItems(
    videoAt(1, [track([cue("x", raw, 0, 3)])]),
    new Map()
  );
  assert.strictEqual(items.length, 1);
  assert.ok(items[0].orig.includes("ケニーのもごもご"));
  assert.ok(items[0].orig.includes("That's right"));
});

test("8. kotera と simple で同一ローカライズ", () => {
  const text = "[Kenny mumbles]";
  for (const style of ["kotera", "simple"]) {
    content._resetState();
    content._setState({ userSettings: { style, display_mode: "japanese_only" } });
    const items = content.buildSubtitleDisplayItems(
      videoAt(1, [track([cue("a", text, 0, 2)])]),
      new Map()
    );
    assert.ok(items[0].orig.includes("もごもご"), style);
  }
});

test("9. 空枠・記号だけは非表示のまま", () => {
  assert.ok(content.isSubtitleDisplayTextEmpty("-"));
  assert.ok(content.isSubtitleDisplayTextEmpty(" \n- "));
});

test("10. 発声説明＋台詞が同一行（[gasps] Stan?）", () => {
  const raw = "[gasps] Stan?";
  const out = content.applyDisplayVocalStageLocalization(raw);
  assert.ok(out.includes("[息を呑む]"));
  assert.ok(out.includes("Stan?"));
  assert.strictEqual(content.extractSpeakerMeta(raw, null).speaker, null);
});

test("11. キャッシュ訳に英語の発声説明が残っても表示だけ日本語化", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", mask_kenny_mumble: false, display_mode: "japanese_only" }
  });
  const meta = content.cueLineMeta(cue("g", "-[Kenny mumbles]\n-そうだね。", 0, 2));
  content.storeTranslationResult(meta, "-[Kenny mumbles]\n-そうだね。", "kotera");
  const items = content.buildSubtitleDisplayItems(
    videoAt(1, [track([cue("g", meta.translationText, 0, 2)])]),
    new Map()
  );
  assert.strictEqual(items.length, 1);
  assert.ok(items[0].trans.includes("ケニーのもごもご"));
  assert.ok(items[0].trans.includes("そうだね"));
  assert.ok(!items[0].trans.includes("[Kenny mumbles]"));
});

test("12. gasps / laughs 単独定型", () => {
  assert.strictEqual(vocal.localizeVocalStageBracketsInText("[gasps]"), "[息を呑む]");
  assert.strictEqual(vocal.localizeVocalStageBracketsInText("[Stan laughs]"), "[スタンの笑い声]");
});

test("13. [dance music pumping] 単独", () => {
  assert.strictEqual(
    vocal.localizeVocalStageBracketsInText("[dance music pumping]"),
    "[ダンスミュージックが鳴り響く]"
  );
});

test("14. 先頭ハイフン付き dance music", () => {
  const raw = "- [dance music pumping]";
  const out = content.applyDisplayVocalStageLocalization(raw);
  assert.ok(out.includes("[ダンスミュージックが鳴り響く]"));
  assert.ok(!out.includes("dance music pumping"));
});

test("15. 説明と通常台詞の混在", () => {
  const raw = "- [dance music pumping]\n-Stan, look!";
  const out = content.applyDisplayVocalStageLocalization(raw);
  assert.ok(out.includes("[ダンスミュージックが鳴り響く]"));
  assert.ok(out.includes("Stan, look!"));
});

test("16. 未知ブラケットは原文維持（dance 追加で他は不変）", () => {
  const unk = "[synthwave crescendo]";
  assert.strictEqual(vocal.localizeVocalStageBracketsInText(unk), unk);
});

test("17. 表示ローカライズは保存原文・キーを変えない", () => {
  content._resetState();
  const c = cue("dm", "- [dance music pumping]", 370, 375);
  const meta = content.cueLineMeta(c);
  const keyBefore = content.buildTranslationLookupKey(meta, "kotera");
  const localized = content.applyDisplayVocalStageLocalization(meta.translationText);
  const metaAfter = content.cueLineMeta(c);
  const keyAfter = content.buildTranslationLookupKey(metaAfter, "kotera");
  assert.strictEqual(keyBefore, keyAfter);
  assert.ok(localized.includes("ダンスミュージック"));
  assert.ok(meta.text.includes("dance music pumping"));
  assert.strictEqual(metaAfter.text, meta.text);
});

test("18. 未訳 orig フォールバック経路で日本語表示（simple/kotera）", () => {
  const raw = "- [dance music pumping]";
  for (const style of ["kotera", "simple"]) {
    content._resetState();
    content._setState({
      userSettings: { style, display_mode: "japanese_only", mask_kenny_mumble: false }
    });
    const items = content.buildSubtitleDisplayItems(
      videoAt(372.6, [track([cue("dm", raw, 370, 375)])]),
      new Map()
    );
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].isTranslated, false);
    const line = content.primarySubtitleLine(items[0], "japanese_only");
    assert.ok(line.includes("ダンスミュージックが鳴り響く"));
    assert.ok(!line.includes("dance music pumping"));
  }
});

test("19. キャッシュ訳内の英語括弧も表示だけ置換", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "simple", display_mode: "japanese_only", mask_kenny_mumble: false }
  });
  const meta = content.cueLineMeta(cue("dm2", "- [dance music pumping]", 370, 375));
  content.storeTranslationResult(meta, "- [dance music pumping]", "simple");
  assert.ok(content.hasStoredTranslation(meta, "simple"));
  const items = content.buildSubtitleDisplayItems(
    videoAt(372.6, [track([cue("dm2", meta.translationText, 370, 375)])]),
    new Map()
  );
  assert.strictEqual(items[0].isTranslated, true);
  assert.ok(items[0].trans.includes("ダンスミュージック"));
  assert.ok(!items[0].trans.includes("[dance music pumping]"));
});

test("20. 後続の通常台詞へ影響しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", display_mode: "japanese_only", mask_kenny_mumble: false }
  });
  const ja = "座りなさい。";
  const danceMeta = content.cueLineMeta(cue("d", "- [dance music pumping]", 370, 375));
  const lineMeta = content.cueLineMeta(cue("s", "Have a seat.", 375, 380));
  content.storeTranslationResult(lineMeta, ja, "kotera");
  const items = content.buildSubtitleDisplayItems(
    videoAt(377, [
      track([
        cue("d", danceMeta.translationText, 370, 375),
        cue("s", "Have a seat.", 375, 380)
      ])
    ])
  );
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].cueId, "s");
  assert.strictEqual(items[0].trans, ja);
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
