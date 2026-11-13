/**
 * シーク後表示・タイムアウト後の inFlight 解放・キャッシュ表示（オフライン）
 */

const assert = require("assert");
const { buildKeyedRpcResponse } = require("./helpers/keyed_rpc_response.js");

const storageData = {};
let messageHandler = null;

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (msg, callback) => {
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
        Object.assign(storageData, obj);
      }
    },
    onChanged: { addListener: () => {} }
  }
};

function mockElement(id) {
  return {
    id: id || "",
    innerHTML: "",
    className: "",
    style: {},
    textContent: "",
    appendChild() {}
  };
}

global.document = {
  body: { appendChild: () => {} },
  getElementById: (id) => {
    if (id === "sp-subtitle-container") return mockElement(id);
    return null;
  },
  createElement: (tag) => {
    const el = mockElement();
    if (tag === "div") {
      Object.defineProperty(el, "textContent", {
        set(v) {
          el.innerHTML = String(v);
        },
        get() {
          return el.innerHTML;
        }
      });
    }
    return el;
  },
  fullscreenElement: null,
  addEventListener: () => {},
  removeEventListener: () => {}
};

const content = require("../content.js");

function koteraKey(text) {
  return content.buildTranslationLookupKey(
    { text, speaker: null, multiSpeaker: false },
    "kotera"
  );
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end };
}

function track(cues) {
  return { mode: "hidden", kind: "subtitles", cues, activeCues: null };
}

function videoAt(t, tracks) {
  return { currentTime: t, textTracks: tracks, length: tracks.length, classList: { add: () => {}, remove: () => {}, has: () => false } };
}

let passed = 0;
let failed = 0;

async function test(title, fn) {
  try {
    content._resetState();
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
    messageHandler = null;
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
  console.log("=== Seek / Timeout / Cache Display Recovery ===\n");

  await test("1. タイムアウト後も別行の inFlight は独立（永続失敗で解放）", async () => {
    const session = content.switchEpisodeSession("/episodes/seek-a", "kotera");
    content._setTestRpcTimeoutOverride(20);
    const early = { text: "Early line", speaker: null, multiSpeaker: false };
    const late = { text: "Late line", speaker: null, multiSpeaker: false };
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) cb({ success: false, error: "bg failed" });
      }, 80);
      return new Promise(() => {});
    };
    content.enqueueBatch([early], session);
    await delay(25);
    assert.ok(content._getState().inFlightTexts.size > 0);
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "後続の訳");
      if (cb) cb(res);
      return Promise.resolve(res);
    };
    content.enqueueBatch([late], session);
    await delay(120);
    assert.strictEqual(content.resolveStoredTranslation(late, "kotera"), "後続の訳");
  });

  await test("2. API失敗後も translatedMap の既存訳は残る", async () => {
    const session = content.switchEpisodeSession("/episodes/seek-b", "kotera");
    const line = { text: "Cached before fail", speaker: null, multiSpeaker: false };
    content.storeTranslationResult(line, "失敗前の訳", "kotera");
    messageHandler = () => Promise.reject(new Error("Request timed out after 60000ms"));
    content.enqueueBatch([{ text: "Will fail", speaker: null, multiSpeaker: false }], session);
    await delay(50);
    assert.strictEqual(content.resolveStoredTranslation(line, "kotera"), "失敗前の訳");
  });

  await test("3. シーク相当：保存済み cue はキャッシュから日本語表示", async () => {
    const earlyText = "Morning line";
    content.storeTranslationResult({
      text: earlyText,
      cueId: "e1",
      speaker: null,
      multiSpeaker: false,
      start: 118,
      end: 122
    }, "午前の訳", "kotera");
    const v = videoAt(120, [track([cue("e1", earlyText, 118, 122)])]);
    const items = content.buildSubtitleDisplayItems(v, content._getState().translatedMap);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].isTranslated, true);
    assert.strictEqual(items[0].trans, "午前の訳");
    assert.strictEqual(content.primarySubtitleLine(items[0], "japanese_only"), "午前の訳");
  });

  await test("4. 未翻訳は英語表示だが、失敗と共存してキャッシュ行だけ訳出し", async () => {
    content.storeTranslationResult({
      text: "Known",
      cueId: "k",
      speaker: null,
      multiSpeaker: false,
      start: 718,
      end: 722
    }, "既知", "kotera");
    const map = content._getState().translatedMap;
    const v = videoAt(720, [
      track([
        cue("k", "Known", 718, 722),
        cue("u", "Unknown at 12min", 720, 724)
      ])
    ]);
    const items = content.buildSubtitleDisplayItems(v, map);
    assert.strictEqual(items.length, 2);
    const known = items.find((i) => i.orig.includes("Known"));
    const unknown = items.find((i) => i.orig.includes("Unknown"));
    assert.strictEqual(known.isTranslated, true);
    assert.strictEqual(unknown.isTranslated, false);
    assert.ok(unknown.trans.includes("Unknown"));
  });

  await test("5. 別 video 参照では render をスキップ（currentVideo ガード）", async () => {
    const v1 = videoAt(1, [track([cue("a", "Line", 0, 2)])]);
    const v2 = videoAt(1, [track([cue("b", "Other", 0, 2)])]);
    content._setState({ currentVideo: v1 });
    assert.doesNotThrow(() => content.renderActiveSubtitles(v2));
  });

  await test("6. ユーザーによるスタイル変更では map を新バケットへ持ち越さない", async () => {
    const session = content.switchEpisodeSession("/episodes/style-rebind", "kotera");
    const line = { text: "Before style switch", cueId: "c-style", speaker: null, multiSpeaker: false };
    content.storeTranslationResult(line, "切替前訳", "kotera");
    const oldKey = session.cacheKey;
    content.switchEpisodeSession("/episodes/style-rebind", "simple");
    const state = content._getState();
    assert.strictEqual(content.resolveStoredTranslation(line, "simple"), null);
    assert.notStrictEqual(state.currentSession.cacheKey, oldKey);
  });

  await test("7. RPCタイムアウト後の遅延成功で prefetch 再送を増やさない", async () => {
    const session = content.switchEpisodeSession("/episodes/prefetch", "kotera");
    content._setTestRpcTimeoutOverride(20);
    content._setState({
      currentVideo: videoAt(600, [track([cue("x", "Line at 10m", 590, 610)])]),
      currentSession: session
    });
    const line = content.cueLineMeta({ id: "c", text: "Line at 10m", startTime: 590, endTime: 610 });
    let apiCalls = 0;
    messageHandler = (msg, cb) => {
      apiCalls++;
      setTimeout(() => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "10分の訳"));
      }, 80);
      return new Promise(() => {});
    };
    content.enqueueBatch([line], session);
    await delay(25);
    assert.ok(content._getState().inFlightTexts.size > 0);
    content.triggerPrefetch(content._getState().currentVideo);
    await delay(120);
    assert.ok(apiCalls >= 1 && apiCalls <= 2, `expected 1-2 API calls, got ${apiCalls}`);
    assert.strictEqual(content.resolveStoredTranslation(line, "kotera"), "10分の訳");
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
