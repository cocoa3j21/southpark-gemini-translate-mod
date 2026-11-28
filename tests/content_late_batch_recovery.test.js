/**
 * 遅延成功回収・結果受付・保存タイマー・ジョブ重複抑止（オフライン）
 */

const assert = require("assert");

const storageData = {};
let storageSetLog = [];
let messageHandler = null;
let messageCallCount = 0;

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (msg, callback) => {
      messageCallCount++;
      if (typeof messageHandler === "function") {
        return messageHandler(msg, callback);
      }
      const res = buildKeyedRpcResponse(msg, (t) => `訳:${t}`);
      if (typeof callback === "function") callback(res);
      return Promise.resolve(res);
    }
  },
  storage: {
    local: {
      get: async (key) => {
        if (typeof key === "string") return { [key]: storageData[key] };
        if (Array.isArray(key)) {
          const res = {};
          for (const k of key) res[k] = storageData[k];
          return res;
        }
        return { ...storageData };
      },
      set: async (obj) => {
        storageSetLog.push(obj);
        Object.assign(storageData, obj);
      }
    },
    onChanged: { addListener: () => {} }
  }
};

global.document = {
  body: { appendChild: () => {} },
  getElementById: () => null,
  createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} }, appendChild: () => {} }),
  fullscreenElement: null,
  addEventListener: () => {},
  removeEventListener: () => {}
};

const content = require("../content.js");
const bg = require("../background.js");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function koteraKey(text) {
  return content.buildTranslationLookupKey(
    { text, speaker: null, multiSpeaker: false },
    "kotera"
  );
}

function line(text, id) {
  return {
    text,
    cueId: id,
    speaker: null,
    multiSpeaker: false,
    start: 0,
    end: 1
  };
}

function buildKeyedRpcResponse(msg, mapFn) {
  const meta = Array.isArray(msg.lineMeta) ? msg.lineMeta : [];
  return {
    success: true,
    usedModel: msg.modelName || "gemini-flash-latest",
    translationsKeyed: meta.map((m, i) => ({
      id: m.requestId,
      text: typeof mapFn === "function"
        ? mapFn(msg.texts && msg.texts[i], i, msg)
        : (msg.texts && msg.texts[i] ? `訳:${msg.texts[i]}` : "")
    }))
  };
}

function keyedAcceptRes(items, session, texts) {
  const batch = content.ensureBatchRequestIds(items, session);
  const msg = content.buildTranslateBatchMessage(batch, session);
  return buildKeyedRpcResponse(
    {
      ...msg,
      texts: batch.map((b) => b.text),
      lineMeta: batch.map((b) => content.lineMetaForTranslation(b))
    },
    (_, i) => texts[i]
  );
}

let passed = 0;
let failed = 0;

async function test(title, fn) {
  try {
    content._resetState();
    content._setTestRpcTimeoutOverride(null);
    content._setState({
      userSettings: {
        engine: "gemini",
        gemini_key: "k",
        gemini_model: "gemini-flash-latest",
        style: "kotera",
        display_mode: "japanese_only",
        show_notifications: false
      },
      isCacheLoaded: true
    });
    for (const k of Object.keys(storageData)) delete storageData[k];
    storageSetLog = [];
    messageCallCount = 0;
    messageHandler = null;
    bg.inFlightRequests.clear();
    await fn();
    console.log(`  [PASS] ${title}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${title}`);
    console.error(err);
    failed++;
  }
}

async function run() {
  console.log("=== Late Batch Recovery / Accept Pipeline ===\n");

  await test("1. 通常成功：結果受付と保存予約が1回", async () => {
    const session = content.switchEpisodeSession("/ep/late-1", "kotera");
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "A訳");
      if (cb) cb(res);
      return new Promise(() => {});
    };
    content.enqueueBatch([line("A")], session);
    await delay(80);
    assert.strictEqual(content.resolveStoredTranslation(line("A"), "kotera"), "A訳");
    assert.strictEqual(messageCallCount, 1);
    assert.strictEqual(content._getState().acceptedBatchKeys.size, 1);
    await delay(1100);
    assert.ok(storageSetLog.length >= 1);
    assert.strictEqual(content._getState().acceptedBatchKeys.size, 1);
  });

  await test("2. RPCタイムアウト後の成功：訳を回収できる", async () => {
    const session = content.switchEpisodeSession("/ep/late-2", "kotera");
    content._setTestRpcTimeoutOverride(25);
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) {
          cb(buildKeyedRpcResponse(msg, () => "遅延訳"));
        }
      }, 60);
      return new Promise(() => {});
    };
    content.enqueueBatch([line("Late")], session);
    await delay(30);
    assert.strictEqual(content.resolveStoredTranslation(line("Late"), "kotera"), null);
    assert.ok(content._getState().inFlightTexts.size > 0);
    await delay(80);
    assert.strictEqual(content.resolveStoredTranslation(line("Late"), "kotera"), "遅延訳");
    assert.strictEqual(content._getState().inFlightTexts.size, 0);
  });

  await test("3. 過去cueの成功：保存されるが現在有効cueへ割り込まない", async () => {
    const session = content.switchEpisodeSession("/ep/late-3", "kotera");
    const past = line("Past cue text", "past-1");
    const batch = content.ensureBatchRequestIds([past], session);
    const snap2 = content.buildBatchAcceptSnapshot(batch, session);
    const res = keyedAcceptRes(batch, session, ["過去の訳"]);
    const out = content.acceptBatchTranslationResult(snap2, batch, session, res, { source: "test" });
    assert.strictEqual(out.accepted, true);
    const v = {
      currentTime: 500,
      textTracks: [{
        mode: "hidden",
        cues: [
          { id: "cur", text: "Current", startTime: 498, endTime: 502 },
          { id: "past-1", text: "Past cue text", startTime: 10, endTime: 12 }
        ],
        activeCues: null
      }],
      length: 1,
      classList: { add: () => {}, remove: () => {}, has: () => false }
    };
    const items = content.buildSubtitleDisplayItems(v, content._getState().translatedMap);
    const cur = items.find((i) => i.orig.includes("Current"));
    assert.ok(cur);
    assert.ok(!cur.trans.includes("過去"));
    assert.strictEqual(content.resolveStoredTranslation(past, "kotera"), "過去の訳");
  });

  await test("4. 翻訳条件変更後の応答：現在のmapへ混ざらない", async () => {
    const session = content.switchEpisodeSession("/ep/late-4", "kotera");
    const item = line("Cond");
    const batch = content.ensureBatchRequestIds([item], session);
    const snap = content.buildBatchAcceptSnapshot(batch, session);
    content._setState({
      userSettings: { ...content._getState().userSettings, style: "simple" }
    });
    content.switchEpisodeSession(content._getState().currentPath || "/ep/late-4", "simple");
    const res = keyedAcceptRes(batch, session, ["混ぜない"]);
    const out = content.acceptBatchTranslationResult(snap, batch, session, res, { source: "test" });
    assert.strictEqual(out.accepted, false);
    assert.strictEqual(out.reason, "context_mismatch");
    assert.strictEqual(content.resolveStoredTranslation(item, "kotera"), null);
  });

  await test("5. 古い保存タイマー：新バケットへ書かない", async () => {
    const session = content.switchEpisodeSession("/ep/late-5", "kotera");
    const item = line("SaveMe");
    content.storeTranslationResult(item, "保存対象", "kotera");
    const oldKey = session.cacheKey;
    content.scheduleSaveEpisodeCache(session);
    content._setState({
      userSettings: { ...content._getState().userSettings, style: "simple" }
    });
    content.switchEpisodeSession(session.path, "simple");
    assert.notStrictEqual(content._getState().currentSession.cacheKey, oldKey);
    await delay(1100);
    const wroteOld = storageSetLog.some((obj) => Object.prototype.hasOwnProperty.call(obj, oldKey));
    assert.strictEqual(wroteOld, false);
  });

  await test("6. タイムアウト後の再要求：実行中APIを重複させない", async () => {
    const session = content.switchEpisodeSession("/ep/late-6", "kotera");
    content._setTestRpcTimeoutOverride(20);
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "一回だけ"));
      }, 120);
      return new Promise(() => {});
    };
    const item = line("Dup");
    content.enqueueBatch([item], session);
    await delay(25);
    content.enqueueBatch([item], session);
    await delay(150);
    assert.strictEqual(content._getState().acceptedBatchKeys.size, 1);
    assert.strictEqual(content.resolveStoredTranslation(item, "kotera"), "一回だけ");
  });

  await test("7. ジョブ期限切れ：次モデル試行を始めない", async () => {
    bg.setGeminiRuntimeForTests({
      listCache: { availableIds: ["gemini-3.5-flash-lite"] }
    });
    let generateFetches = 0;
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("/models?")) {
        return {
          ok: true,
          json: async () => ({
            models: [{
              name: "models/gemini-3.5-flash-lite",
              supportedGenerationMethods: ["generateContent"]
            }]
          })
        };
      }
      if (!u.includes("generateContent")) throw new Error(`unexpected fetch: ${u}`);
      generateFetches++;
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 80);
        if (opts && opts.signal) {
          opts.signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("Aborted"));
          });
        }
      });
      return { ok: false, status: 404, text: async () => "not found" };
    };
    try {
      await assert.rejects(
        () => bg.handleTranslateBatch({
          texts: ["x"],
          lineMeta: [{ requestId: "job-r1", id: null, speaker: null, multiSpeaker: false }],
          engine: "gemini",
          apiKey: "k",
          style: "kotera",
          modelName: "gemini-flash-latest",
          jobDeadlineMs: 40
        }),
        /deadline exceeded|Aborted/i
      );
      assert.strictEqual(generateFetches, 1);
    } finally {
      delete global.fetch;
    }
  });

  await test("8. 失敗後：同時実行枠が解放され後続要求が進む", async () => {
    const session = content.switchEpisodeSession("/ep/late-8", "kotera");
    messageHandler = (msg, cb) => {
      const res = { success: false, error: "fail", isRetryable: false };
      if (cb) cb(res);
      return new Promise(() => {});
    };
    content.enqueueBatch([line("Fail")], session);
    await delay(60);
    assert.strictEqual(content._getState().inFlightTexts.size, 0);
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "後続OK");
      if (cb) cb(res);
      return new Promise(() => {});
    };
    content.enqueueBatch([line("Next")], session);
    await delay(60);
    assert.strictEqual(content.resolveStoredTranslation(line("Next"), "kotera"), "後続OK");
  });

  await test("9. 保存済み訳：API失敗中でもシーク後に表示できる", async () => {
    const session = content.switchEpisodeSession("/ep/late-9", "kotera");
    content.storeTranslationResult({
      text: "Cached line",
      cueId: "c1",
      speaker: null,
      multiSpeaker: false,
      start: 198,
      end: 202
    }, "既存訳", "kotera");
    const v = {
      currentTime: 200,
      textTracks: [{
        mode: "hidden",
        cues: [{ id: "c1", text: "Cached line", startTime: 198, endTime: 202 }],
        activeCues: null
      }],
      length: 1,
      classList: { add: () => {}, remove: () => {}, has: () => false }
    };
    content._setTestRpcTimeoutOverride(20);
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) cb({ success: false, error: "late fail" });
      }, 50);
      return new Promise(() => {});
    };
    content.enqueueBatch([line("Will timeout")], session);
    await delay(40);
    const items = content.buildSubtitleDisplayItems(v, null);
    assert.strictEqual(items[0].trans, "既存訳");
    assert.strictEqual(session.path, "/ep/late-9");
  });

  await test("acceptKey は background dedupe と一致", () => {
    const session = content.switchEpisodeSession("/ep/key", "kotera");
    const msg = content.buildTranslateBatchMessage([line("K")], session);
    assert.strictEqual(content.buildBatchAcceptKey(msg), bg.getBatchDedupeKey(msg));
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
