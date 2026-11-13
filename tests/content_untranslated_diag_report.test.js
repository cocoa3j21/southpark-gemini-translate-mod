/**
 * sp_diag 時の未訳表示サマリー（メモリのみ）
 */

const assert = require("assert");
const content = require("../content.js");
const plan = require("../context_translation_plan.js");

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end, voice: null };
}

function track(cues) {
  return { mode: "hidden", cues, activeCues: null };
}

function videoAt(t, tracks) {
  return { currentTime: t, textTracks: tracks, length: tracks.length };
}

function visibleItem(overrides) {
  const base = {
    orig: overrides.orig || "Hello",
    cacheText: overrides.cacheText || "Hello",
    trans: overrides.orig || "Hello",
    isTranslated: !!overrides.isTranslated,
    speaker: null,
    multiSpeaker: false,
    contextFingerprint: "",
    cueId: overrides.cueId || "c1",
    start: overrides.start ?? 0,
    end: overrides.end ?? 2
  };
  return { ...base, ...overrides };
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

console.log("=== Untranslated diag report ===\n");

test("1. 診断OFFでは記録しない", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: false });
  content._setState({
    currentPath: "/ep/a",
    currentSession: content.createEpisodeSession("/ep/a", "simple")
  });
  const v = videoAt(1, [track([cue("c1", "Hi", 0, 2)])]);
  content.recordUntranslatedVisibleDiag(v, [
    visibleItem({ orig: "Hi", cacheText: "Hi", cueId: "c1" })
  ]);
  const report = content.spUntranslatedReport("/ep/a");
  assert.strictEqual(report.count, 0);
});

test("2. 未訳のみ記録（no_entry）", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    currentPath: "/ep/b",
    currentSession: content.createEpisodeSession("/ep/b", "simple")
  });
  const v = videoAt(5.5, [track([cue("c1", "Untranslated line", 5, 7)])]);
  content.recordUntranslatedVisibleDiag(v, [
    visibleItem({
      orig: "Untranslated line",
      cacheText: "Untranslated line",
      cueId: "c1",
      start: 5,
      end: 7
    })
  ]);
  const report = content.spUntranslatedReport("/ep/b");
  assert.strictEqual(report.count, 1);
  assert.strictEqual(report.items[0].cueId, "c1");
  assert.strictEqual(report.items[0].reason, "保存エントリなし");
  assert.strictEqual(report.items[0].resolveOutcome, "no_entry");
  assert.strictEqual(report.items[0].currentTime, 5.5);
});

test("3. 同一cueは重複記録しない", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    currentPath: "/ep/c",
    currentSession: content.createEpisodeSession("/ep/c", "simple")
  });
  const v = videoAt(1, [track([])]);
  const item = visibleItem({ cueId: "dup", cacheText: "Same", orig: "Same" });
  content.recordUntranslatedVisibleDiag(v, [item]);
  content.recordUntranslatedVisibleDiag(v, [item]);
  assert.strictEqual(content.spUntranslatedReport("/ep/c").count, 1);
});

test("4. 話数が変わると混在しない", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  const epA = content.createEpisodeSession("/ep/ep-a", "simple");
  const epB = content.createEpisodeSession("/ep/ep-b", "simple");
  content._setState({ currentSession: epA, currentPath: epA.path });
  const v = videoAt(2, [track([])]);
  content.recordUntranslatedVisibleDiag(v, [
    visibleItem({ cueId: "a1", orig: "A", cacheText: "A" })
  ]);
  content._setState({ currentSession: epB, currentPath: epB.path });
  content.recordUntranslatedVisibleDiag(v, [
    visibleItem({ cueId: "b1", orig: "B", cacheText: "B" })
  ]);
  assert.strictEqual(content.spUntranslatedReport("/ep/ep-a").count, 1);
  assert.strictEqual(content.spUntranslatedReport("/ep/ep-a").items[0].cueId, "a1");
  assert.strictEqual(content.spUntranslatedReport("/ep/ep-b").count, 1);
  assert.strictEqual(content.spUntranslatedReport("/ep/ep-b").items[0].cueId, "b1");
});

test("5. 訳ありは記録しない・表示結果は従来どおり", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    userSettings: { style: "simple", display_mode: "japanese_only" },
    currentPath: "/ep/d",
    currentSession: content.createEpisodeSession("/ep/d", "simple")
  });
  const meta = content.cueLineMeta(cue("t", "Line", 0, 2));
  content.storeTranslationResult(meta, "訳", "simple");
  const items = content.buildSubtitleDisplayItems(
    videoAt(1, [track([cue("t", "Line", 0, 2)])])
  );
  assert.strictEqual(items[0].isTranslated, true);
  content.recordUntranslatedVisibleDiag(videoAt(1, [track([])]), items);
  assert.strictEqual(content.spUntranslatedReport("/ep/d").count, 0);
});

test("6. spUntranslatedReport はモジュールから呼べる", () => {
  assert.strictEqual(typeof content.spUntranslatedReport, "function");
});

test("7. キー不一致時のみ詳細診断フィールド（最大3 alt）", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    userSettings: {
      style: "kotera",
      context_translation_enabled: true
    },
    currentPath: "/ep/km",
    currentSession: content.createEpisodeSession("/ep/km", "kotera")
  });
  const cues = [
    { id: "prior1", start: 128, end: 129, text: "Before" },
    { id: "km1", start: 130, end: 132, text: "Diaper line" },
    { id: "fol1", start: 133, end: 134, text: "After A" }
  ];
  const fpStored = plan.buildContextCacheFingerprint(
    plan.buildContextPacket(cues[1], cues)
  );
  const cuesWider = [
    cues[0],
    cues[1],
    { id: "fol2", start: 133, end: 134, text: "After B" }
  ];
  const fpDisplay = plan.buildContextCacheFingerprint(
    plan.buildContextPacket(cuesWider[1], cuesWider)
  );
  assert.notStrictEqual(fpStored, fpDisplay);
  const saved = {
    cueId: "km1",
    text: "Diaper line",
    speaker: null,
    multiSpeaker: false,
    start: 130,
    end: 132,
    contextFingerprint: fpStored
  };
  content.storeTranslationResult(saved, "訳A", "kotera");
  const v = videoAt(131.5, [track([])]);
  content.recordUntranslatedVisibleDiag(v, [
    visibleItem({
      cueId: "km1",
      cacheText: "Diaper line",
      orig: "Diaper line",
      start: 130,
      end: 132,
      contextFingerprint: fpDisplay
    })
  ]);
  const row = content.spUntranslatedReport("/ep/km").items[0];
  assert.strictEqual(row.reason, content.UNTRANSLATED_REASON_KEY_MISMATCH);
  assert.ok(row.lookupKeyNow.includes("ctxfp"));
  assert.ok(row.display.contextFingerprint.length > 20);
  assert.strictEqual(row.display.contextFingerprint, fpDisplay);
  assert.strictEqual(row.display.start, 130);
  assert.strictEqual(row.display.textHead, "Diaper line");
  assert.ok(Array.isArray(row.storedAlt));
  assert.strictEqual(row.storedAlt.length, 1);
  assert.strictEqual(row.storedAlt[0].altKeyRelation, "different_key");
  assert.strictEqual(row.storedAlt[0].sameLookupKeyAsNow, false);
  assert.strictEqual(row.storedAlt[0].entryContextFingerprint, fpStored);
  assert.strictEqual(row.storedAlt[0].contextFingerprintDiff.equal, false);
  assert.ok(row.storedAlt[0].contextFingerprintComponents.parseable);
  assert.ok(Array.isArray(row.storedAlt[0].altKeyMismatch));
  assert.ok(row.storedAlt[0].altKeyMismatch.includes("contextFingerprint"));
  assert.strictEqual(row.storedAltKeySummary.storedAltKeyRelation, "all_unique_alt_keys");
  assert.strictEqual(row.context_translation_enabled, true);
  assert.strictEqual(row.style, "kotera");
  assert.ok(!("trans" in row));
});

test("9. fingerprint 差分位置は80文字超でも全文で特定できる", () => {
  const pad = "z".repeat(90);
  const fpDisplay = `ctxp1:km-long:${pad}A|prior:p1:prior`;
  const fpStored = `ctxp1:km-long:${pad}B|prior:p1:prior`;
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentPath: "/ep/longfp",
    currentSession: content.createEpisodeSession("/ep/longfp", "kotera")
  });
  content.storeTranslationResult(
    {
      cueId: "km-long",
      text: "Line",
      speaker: null,
      multiSpeaker: false,
      start: 1,
      end: 2,
      contextFingerprint: fpStored
    },
    "訳",
    "kotera"
  );
  content.recordUntranslatedVisibleDiag(videoAt(1.5, [track([])]), [
    visibleItem({
      cueId: "km-long",
      cacheText: "Line",
      orig: "Line",
      start: 1,
      end: 2,
      contextFingerprint: fpDisplay
    })
  ]);
  const alt = content.spUntranslatedReport("/ep/longfp").items[0].storedAlt[0];
  assert.strictEqual(alt.entryContextFingerprint.length, fpStored.length);
  assert.ok(alt.contextFingerprintDiff.firstDiffIndex > 80);
  assert.strictEqual(
    alt.contextFingerprintDiff.displayAround[alt.contextFingerprintDiff.firstDiffIndex - alt.contextFingerprintDiff.aroundStartIndex],
    "A"
  );
  assert.strictEqual(
    alt.contextFingerprintDiff.storedAround[alt.contextFingerprintDiff.firstDiffIndex - alt.contextFingerprintDiff.aroundStartIndex],
    "B"
  );
});

test("10. fingerprint 構成要素の差（following のみ）", () => {
  const diff = content.diagFingerprintComponentDiff(
    "ctxp1:t:id-f1:following",
    "ctxp1:t:id-f2:following"
  );
  assert.strictEqual(diff.parseable, true);
  assert.ok(diff.differingParts.some((p) => p.part === "onlyInDisplay"));
  assert.ok(diff.differingParts.some((p) => p.part === "onlyInStored"));
});

test("8. 保存エントリなしはキー不一致詳細を付けない", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: true });
  content._setState({
    currentPath: "/ep/plain",
    currentSession: content.createEpisodeSession("/ep/plain", "simple")
  });
  content.recordUntranslatedVisibleDiag(videoAt(1, [track([])]), [
    visibleItem({ cueId: "new1", cacheText: "Only", orig: "Only" })
  ]);
  const row = content.spUntranslatedReport("/ep/plain").items[0];
  assert.strictEqual(row.reason, "保存エントリなし");
  assert.strictEqual(row.lookupKeyNow, undefined);
  assert.strictEqual(row.storedAlt, undefined);
});

console.log(`\nResult: ${passed} passed`);
