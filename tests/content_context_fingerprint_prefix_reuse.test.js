/**
 * context fingerprint: following 接頭辞一致によるキャッシュ再利用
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

const TARGET_ID = "338531835627684841182557814400";
const ORIG = "Well, I have to take medicine for it every day.";

function orderedCues(followingCount) {
  const cues = [
    { id: "prior-shared", start: 100, end: 101, text: "Prior line" },
    {
      id: TARGET_ID,
      start: 102,
      end: 104,
      text: ORIG
    }
  ];
  for (let i = 0; i < followingCount; i++) {
    cues.push({
      id: `fol-${i + 1}`,
      start: 105 + i,
      end: 106 + i,
      text: `Following ${i + 1}`
    });
  }
  return cues;
}

function fingerprintForTarget(followingCount) {
  const cues = orderedCues(followingCount);
  const target = cues.find((c) => c.id === TARGET_ID);
  return plan.buildContextCacheFingerprint(plan.buildContextPacket(target, cues));
}

function lineMeta(followingCount) {
  return {
    cueId: TARGET_ID,
    text: ORIG,
    speaker: null,
    multiSpeaker: false,
    start: 102,
    end: 104,
    contextFingerprint: fingerprintForTarget(followingCount)
  };
}

function storeWithFollowingCount(count, trans) {
  const fp = fingerprintForTarget(count);
  content.storeTranslationResult(
    {
      cueId: TARGET_ID,
      text: ORIG,
      speaker: null,
      multiSpeaker: false,
      start: 102,
      end: 104,
      contextFingerprint: fp
    },
    trans,
    "kotera"
  );
  return fp;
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

console.log("=== Context fingerprint following prefix reuse ===\n");

test("1. 実測パターン: 保存 following 1 / 3、表示 4 → 最長一致(3)を採用", () => {
  content._resetState();
  content.applyDiagStorageFlag({ sp_diag: false });
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentPath: "/ep/med",
    currentSession: content.createEpisodeSession("/ep/med", "kotera")
  });
  storeWithFollowingCount(1, "訳1");
  storeWithFollowingCount(3, "訳3");
  const display = lineMeta(4);
  assert.strictEqual(content.resolveStoredTranslation(display, "kotera"), "訳3");
  const explained = content.explainTranslationResolve(display, "kotera");
  assert.strictEqual(explained.outcome, "hit");
  assert.strictEqual(explained.reuseKind, "following_prefix");
  assert.strictEqual(explained.matchedFollowingCount, 3);
  assert.strictEqual(content.hasStoredTranslation(display, "kotera"), true);
});

test("2. 保存 following 1 のみでも表示 4 で再利用", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/med2", "kotera")
  });
  storeWithFollowingCount(1, "短い文脈訳");
  assert.strictEqual(content.resolveStoredTranslation(lineMeta(4), "kotera"), "短い文脈訳");
});

test("3. prior 不一致は再利用しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/prior", "kotera")
  });
  const cuesSave = [
    { id: "prior-a", start: 1, end: 2, text: "A" },
    { id: TARGET_ID, start: 3, end: 4, text: ORIG },
    { id: "fol-1", start: 5, end: 6, text: "F1" }
  ];
  const cuesDisplay = [
    { id: "prior-b", start: 1, end: 2, text: "B" },
    { id: TARGET_ID, start: 3, end: 4, text: ORIG },
    { id: "fol-1", start: 5, end: 6, text: "F1" },
    { id: "fol-2", start: 7, end: 8, text: "F2" }
  ];
  const target = cuesSave[1];
  content.storeTranslationResult(
    {
      cueId: TARGET_ID,
      text: ORIG,
      speaker: null,
      multiSpeaker: false,
      start: 3,
      end: 4,
      contextFingerprint: plan.buildContextCacheFingerprint(plan.buildContextPacket(target, cuesSave))
    },
    "prior違い",
    "kotera"
  );
  const displayMeta = {
    cueId: TARGET_ID,
    text: ORIG,
    speaker: null,
    multiSpeaker: false,
    start: 3,
    end: 4,
    contextFingerprint: plan.buildContextCacheFingerprint(
      plan.buildContextPacket(cuesDisplay[1], cuesDisplay)
    )
  };
  assert.strictEqual(content.resolveStoredTranslation(displayMeta, "kotera"), null);
});

test("4. following が接頭辞でない（途中不一致）は再利用しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/badfol", "kotera")
  });
  const cuesSave = orderedCues(2);
  content.storeTranslationResult(
    {
      cueId: TARGET_ID,
      text: ORIG,
      speaker: null,
      multiSpeaker: false,
      start: 102,
      end: 104,
      contextFingerprint: fingerprintForTarget(2)
    },
    "保存",
    "kotera"
  );
  const cuesDisplay = orderedCues(3);
  cuesDisplay[3] = { id: "fol-3", start: 108, end: 109, text: "Different" };
  const displayFp = plan.buildContextCacheFingerprint(
    plan.buildContextPacket(cuesDisplay[1], cuesDisplay)
  );
  assert.strictEqual(
    content.resolveStoredTranslation(
      { ...lineMeta(3), contextFingerprint: displayFp },
      "kotera"
    ),
    null
  );
});

test("5. 原文・時刻・話者が違えば再利用しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/meta", "kotera")
  });
  storeWithFollowingCount(1, "訳");
  assert.strictEqual(
    content.resolveStoredTranslation(
      { ...lineMeta(4), text: "Other text", start: 102, end: 104 },
      "kotera"
    ),
    null
  );
  assert.strictEqual(
    content.resolveStoredTranslation({ ...lineMeta(4), start: 99, end: 104 }, "kotera"),
    null
  );
  assert.strictEqual(
    content.resolveStoredTranslation(
      { ...lineMeta(4), speaker: "Stan", multiSpeaker: false },
      "kotera"
    ),
    null
  );
});

test("6. 保存 following が表示より多い場合は再利用しない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/more", "kotera")
  });
  storeWithFollowingCount(4, "多い");
  assert.strictEqual(content.resolveStoredTranslation(lineMeta(2), "kotera"), null);
  assert.ok(
    !plan.followingPrefixContextReuseMatch(fingerprintForTarget(2), fingerprintForTarget(4)).ok
  );
});

test("7. 文脈翻訳 OFF は従来どおり（別キーは不一致）", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "simple", context_translation_enabled: false },
    currentSession: content.createEpisodeSession("/ep/off", "simple")
  });
  const item = {
    cueId: TARGET_ID,
    text: ORIG,
    speaker: null,
    multiSpeaker: false,
    start: 102,
    end: 104,
    contextFingerprint: ""
  };
  content.storeTranslationResult(item, "OFF訳", "simple");
  assert.strictEqual(
    content.resolveStoredTranslation({ ...item, contextFingerprint: fingerprintForTarget(4) }, "simple"),
    null
  );
});

test("8. 別 cueId の訳は表示されない", () => {
  content._resetState();
  content._setState({
    userSettings: { style: "kotera", context_translation_enabled: true },
    currentSession: content.createEpisodeSession("/ep/other", "kotera")
  });
  content.storeTranslationResult(
    {
      cueId: "other-cue",
      text: ORIG,
      speaker: null,
      multiSpeaker: false,
      start: 102,
      end: 104,
      contextFingerprint: fingerprintForTarget(1)
    },
    "別ID",
    "kotera"
  );
  assert.strictEqual(content.resolveStoredTranslation(lineMeta(4), "kotera"), null);
});

console.log(`\nResult: ${passed} passed`);
