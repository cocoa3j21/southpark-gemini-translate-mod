/**
 * [phone rings] 系列：表示単体 + DeepL 統合パイプライン（先読み→RPC→保存→表示）
 */

const assert = require("assert");

let messageHandler = null;

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (msg, cb) => {
      if (typeof messageHandler === "function") {
        return messageHandler(msg, cb);
      }
      return Promise.resolve({ success: false, error: "no handler" });
    }
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

function mockDomEl() {
  return {
    style: {},
    className: "",
    innerHTML: "",
    textContent: "",
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    appendChild: () => {},
    setAttribute: () => {},
    removeAttribute: () => {}
  };
}

const subtitleContainer = mockDomEl();

global.document = {
  body: { appendChild: () => {} },
  getElementById: (id) => {
    if (id === "sp-subtitle-container") return subtitleContainer;
    if (id === "sp-translate-status-badge") return null;
    return null;
  },
  createElement: () => mockDomEl(),
  fullscreenElement: null,
  addEventListener: () => {},
  removeEventListener: () => {}
};

require("../gemini_standard_model.js");
const bg = require("../background.js");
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

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

function buildSeqCues() {
  return [
    cue(SEQ.normalBefore.id, SEQ.normalBefore.en, 0, 4),
    cue(SEQ.phone.id, SEQ.phone.en, 5, 9.5),
    cue(SEQ.afterA.id, SEQ.afterA.en, 8, 12),
    cue(SEQ.afterB.id, SEQ.afterB.en, 12, 16)
  ];
}

function buildSeqVideo(t) {
  return videoAt(t, [track(buildSeqCues())]);
}

const SEQ = {
  normalBefore: {
    id: "cue-before",
    en: "Stan, you know it's almost Valentine's Day.",
    ja: "スタン、もうすぐバレンタインデーだよ。"
  },
  phone: { id: "cue-phone", en: "- [phone rings]", ja: "[電話の呼び出し音]" },
  afterA: { id: "cue-a", en: "Hello?", ja: "もしもし？" },
  afterB: { id: "cue-b", en: "Who is this?", ja: "誰ですか？" }
};

const JA_BY_TEXT = {
  [SEQ.normalBefore.en]: SEQ.normalBefore.ja,
  [SEQ.phone.en]: SEQ.phone.ja,
  [SEQ.afterA.en]: SEQ.afterA.ja,
  [SEQ.afterB.en]: SEQ.afterB.ja
};

/** storageKey 内の `u` = start/end が数値でないときの未知時刻プレースホルダ（buildCacheStorageKey） */
function stageRecord(lineMeta, style) {
  return {
    cueId: lineMeta.cueId || null,
    text: lineMeta.text,
    start: lineMeta.start,
    end: lineMeta.end,
    speaker: lineMeta.speaker,
    multiSpeaker: lineMeta.multiSpeaker,
    storageKey: content.buildTranslationLookupKey(lineMeta, style)
  };
}

function assertMetaStagesEqual(a, b, label) {
  assert.strictEqual(a.cueId, b.cueId, `${label}: cueId`);
  assert.strictEqual(a.text, b.text, `${label}: text`);
  assert.strictEqual(a.start, b.start, `${label}: start`);
  assert.strictEqual(a.end, b.end, `${label}: end`);
  assert.strictEqual(a.speaker, b.speaker, `${label}: speaker`);
  assert.strictEqual(a.multiSpeaker, b.multiSpeaker, `${label}: multiSpeaker`);
  assert.strictEqual(a.storageKey, b.storageKey, `${label}: storageKey`);
}

function prefetchMetasFromVideo(video) {
  const metas = [];
  for (let t = 0; t < video.textTracks.length; t++) {
    const tr = video.textTracks[t];
    if (!tr.cues) continue;
    for (let i = 0; i < tr.cues.length; i++) {
      metas.push(content.cueLineMeta(tr.cues[i]));
    }
  }
  return metas;
}

function activeDisplayMetas(video) {
  const t = video.currentTime;
  const metas = [];
  for (let ti = 0; ti < video.textTracks.length; ti++) {
    const tr = video.textTracks[ti];
    if (!tr.cues) continue;
    for (let i = 0; i < tr.cues.length; i++) {
      const c = tr.cues[i];
      if (content.isCueActiveAtTime(c, t)) {
        metas.push(content.cueLineMeta(c));
      }
    }
  }
  return metas;
}

function setupDeeplSession(style) {
  content._resetState();
  messageHandler = null;
  const session = content.createEpisodeSession("/ep/phone-rings-mock", style);
  content._setState({
    userSettings: {
      style,
      mask_kenny_mumble: false,
      display_mode: "japanese_only",
      engine: "deepl",
      deepl_type: "free",
      deepl_auth: "mock-deepl-key",
      show_notifications: false,
      context_translation_enabled: false
    },
    currentSession: session,
    currentPath: session.path,
    isCacheLoaded: true
  });
  return session;
}

function installDeepLFetch() {
  global.fetch = async (url, opts) => {
    if (!String(url).includes("/v2/translate")) throw new Error(`unexpected fetch: ${url}`);
    const parsed = JSON.parse(String(opts.body || "{}"));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        translations: parsed.text.map((t) => ({ text: JA_BY_TEXT[t] || `訳:${t}` }))
      })
    };
  };
}

function installPipelineHandler(failPredicate) {
  messageHandler = async (msg, cb) => {
    if (typeof failPredicate === "function" && failPredicate(msg)) {
      const bad = { success: false, error: "mock batch fail", isRetryable: false };
      if (cb) cb(bad);
      return Promise.resolve(bad);
    }
    installDeepLFetch();
    const batch = await bg.handleTranslateBatch(msg);
    const res = { success: true, ...batch };
    if (cb) cb(res);
    return Promise.resolve(res);
  };
}

function entryForMeta(meta, style) {
  const key = content.buildTranslationLookupKey(meta, style);
  return content._getState().translatedCueMap.get(key) || null;
}

function displayItemForCueId(video, cueId) {
  const items = content.buildSubtitleDisplayItems(video);
  return items.find((x) => x.cueId === cueId) || null;
}

console.log("=== South Park AI - [phone rings] sequence (offline) ===\n");

test("1. ブラケットcueのキーが後続台詞と独立（kotera / simple）", () => {
  for (const style of ["kotera", "simple"]) {
    content._resetState();
    content._setState({
      userSettings: { style, context_translation_enabled: false }
    });
    const phoneMeta = content.cueLineMeta(cue(SEQ.phone.id, SEQ.phone.en, 5, 9.5));
    const aMeta = content.cueLineMeta(cue(SEQ.afterA.id, SEQ.afterA.en, 8, 12));
    assert.notStrictEqual(
      content.buildTranslationLookupKey(phoneMeta, style),
      content.buildTranslationLookupKey(aMeta, style)
    );
  }
});

test("5. ブラケット行の登録判定：text あり・decorative ではない", () => {
  const meta = content.cueLineMeta(cue(SEQ.phone.id, SEQ.phone.en, 5, 7));
  assert.ok(meta.text && meta.text.length > 0);
  assert.ok(!content.isLineSubtitleDecorativeOnly(meta.text));
});

test("6. phone 単独行は整形後も表示可能（stage 未登録は英括弧のまま）", () => {
  content._resetState();
  const localized = content.applyDisplayVocalStageLocalization("[phone rings]");
  assert.ok(localized.includes("phone rings"));
  assert.ok(!content.isSubtitleDisplayTextEmpty(localized));
});

test("7. japanese_only 未訳時 primary は orig（拡張オーバーレイ経路）", () => {
  content._resetState();
  content._setState({ userSettings: { display_mode: "japanese_only" } });
  assert.strictEqual(content.extensionOverlayControlsSubtitles(), true);
  const items = content.buildSubtitleDisplayItems(
    videoAt(13, [track([cue(SEQ.afterB.id, SEQ.afterB.en, 12, 16)])])
  );
  assert.strictEqual(items[0].isTranslated, false);
  assert.strictEqual(content.primarySubtitleLine(items[0], "japanese_only"), items[0].orig);
});

(async () => {
  async function itest(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (e) {
      failed++;
      console.error(`  [FAIL] ${name}`, e);
    }
  }

  await itest("8. 統合（kotera）: 先読み→DeepL→保存→active cue 表示・キー一致", async () => {
    const style = "kotera";
    const session = setupDeeplSession(style);
    installPipelineHandler();
    const video = buildSeqVideo(13.5);
    content._setState({ currentVideo: video });

    const prefetchMetas = prefetchMetasFromVideo(video);
    const prefetchStages = prefetchMetas.map((m) => stageRecord(m, style));

    const alignmentBefore = {};
    for (const pm of prefetchMetas) {
      const am = content.cueLineMeta(
        buildSeqCues().find((c) => c.id === pm.cueId)
      );
      alignmentBefore[pm.cueId] = {
        prefetch: stageRecord(pm, style),
        active: stageRecord(am, style)
      };
      assertMetaStagesEqual(alignmentBefore[pm.cueId].prefetch, alignmentBefore[pm.cueId].active, pm.cueId);
    }

    await content.triggerPrefetch(video);
    await delay(200);

    for (const pm of prefetchMetas) {
      const entry = entryForMeta(pm, style);
      assert.ok(entry, `saved entry for ${pm.cueId}`);
      assert.strictEqual(entry.orig, pm.text);
      assert.strictEqual(entry.start, pm.start);
      assert.strictEqual(entry.end, pm.end);
      assert.ok(content.resolveStoredTranslation(pm, style), pm.cueId);
    }

    const videoA = buildSeqVideo(10);
    const videoB = buildSeqVideo(13);
    content._setState({ currentVideo: videoA });
    const itemA = displayItemForCueId(videoA, SEQ.afterA.id);
    content._setState({ currentVideo: videoB });
    const itemB = displayItemForCueId(videoB, SEQ.afterB.id);
    assert.ok(itemA && itemB);
    assert.strictEqual(itemA.isTranslated, true);
    assert.strictEqual(itemB.isTranslated, true);
    assert.ok(itemA.trans.includes("もしもし"));
    assert.ok(itemB.trans.includes("誰ですか"));
    assert.strictEqual(content.primarySubtitleLine(itemA, "japanese_only"), itemA.trans);

    const acceptKey = content._getState().acceptedBatchKeys.size;
    assert.ok(acceptKey > 0);
    assert.strictEqual(session.style, style);
  });

  await itest("9. 統合（simple）: 同上パイプライン回帰", async () => {
    const style = "simple";
    setupDeeplSession(style);
    installPipelineHandler();
    const video = buildSeqVideo(13.5);
    content._setState({ currentVideo: video });
    await content.triggerPrefetch(video);
    await delay(200);
    const videoB = buildSeqVideo(13);
    content._setState({ currentVideo: videoB });
    const itemB = displayItemForCueId(videoB, SEQ.afterB.id);
    assert.ok(itemB && itemB.isTranslated);
    assert.ok(itemB.trans.includes("誰ですか"));
  });

  await itest("10. phone だけ未訳：A/B はパイプライン経由で日本語表示", async () => {
    const style = "kotera";
    setupDeeplSession(style);
    const cues = buildSeqCues();
    const video = videoAt(10, [track(cues)]);
    content._setState({ currentVideo: video });

    const beforeMeta = content.cueLineMeta(cues[0]);
    const aMeta = content.cueLineMeta(cues[2]);
    const bMeta = content.cueLineMeta(cues[3]);
    const phoneMeta = content.cueLineMeta(cues[1]);

    installPipelineHandler((msg) => msg.texts.length === 1 && msg.texts[0] === phoneMeta.text);
    content.enqueueBatch([beforeMeta, aMeta, bMeta], content._getState().currentSession);
    await delay(200);

    assert.ok(content.hasStoredTranslation(aMeta, style));
    assert.ok(content.hasStoredTranslation(bMeta, style));
    assert.ok(!content.hasStoredTranslation(phoneMeta, style));

    const itemA = displayItemForCueId(video, SEQ.afterA.id);
    assert.ok(itemA && itemA.isTranslated);
    assert.ok(itemA.trans.includes("もしもし"));

    content.enqueueBatch([phoneMeta], content._getState().currentSession);
    await delay(200);
    assert.ok(!content.hasStoredTranslation(phoneMeta, style));
    assert.ok(content.hasStoredTranslation(bMeta, style), "phone 失敗後も B の保存は維持");
  });

  await itest("11. バッチ失敗後も inFlight 解放・後続バッチで復帰（原文→日本語）", async () => {
    const style = "simple";
    setupDeeplSession(style);
    const video = buildSeqVideo(13);
    content._setState({ currentVideo: video });
    const bMeta = content.cueLineMeta(buildSeqCues()[3]);

    let failOnce = true;
    installPipelineHandler(() => {
      if (failOnce) {
        failOnce = false;
        return true;
      }
      return false;
    });

    content.enqueueBatch([bMeta], content._getState().currentSession);
    await delay(150);
    assert.strictEqual(content.resolveStoredTranslation(bMeta, style), null);
    assert.strictEqual(content._getState().inFlightTexts.size, 0);

    let itemB = displayItemForCueId(video, SEQ.afterB.id);
    assert.ok(itemB);
    assert.strictEqual(itemB.isTranslated, false);
    assert.strictEqual(content.primarySubtitleLine(itemB, "japanese_only"), itemB.orig);

    content.enqueueBatch([bMeta], content._getState().currentSession);
    await delay(150);
    assert.strictEqual(content.resolveStoredTranslation(bMeta, style), SEQ.afterB.ja);
    itemB = displayItemForCueId(video, SEQ.afterB.id);
    assert.strictEqual(itemB.isTranslated, true);
    assert.ok(itemB.trans.includes("誰ですか"));
  });

  await itest("12. 先読み経路と表示経路：cueId/text/start/end/storageKey は同一（コード上変化なし）", async () => {
    const style = "kotera";
    setupDeeplSession(style);
    const video = buildSeqVideo(8.5);
    const cueObjs = buildSeqCues();

    for (const c of cueObjs) {
      const fromTrack = content.cueLineMeta(c);
      const fromActive = content.cueLineMeta(c);
      assertMetaStagesEqual(stageRecord(fromTrack, style), stageRecord(fromActive, style), c.id);
    }

    const urgentPath = content.cueLineMeta(cueObjs[2]);
    const msgItems = [urgentPath];
    const session = content._getState().currentSession;
    const withIds = content.ensureBatchRequestIds(msgItems, session);
    const msg = content.buildTranslateBatchMessage(withIds, session);
    assert.strictEqual(msg.lineMeta[0].start, urgentPath.start);
    assert.strictEqual(msg.lineMeta[0].end, urgentPath.end);

    const displayMeta = content.cueLineMeta(cueObjs[2]);
    assertMetaStagesEqual(
      stageRecord(urgentPath, style),
      stageRecord(displayMeta, style),
      "prefetch-vs-active"
    );
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
