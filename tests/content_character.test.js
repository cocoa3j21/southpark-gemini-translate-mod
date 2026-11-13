/**
 * キャラクター機能の本体検証。
 * content.js のエクスポートを呼び、関数本体は複製しない。
 * 有料APIは呼ばず、chrome.runtime.sendMessage だけをモックする。
 */

const assert = require("assert");
const { buildKeyedRpcResponse } = require("./helpers/keyed_rpc_response.js");

function keyedFromList(msg, texts) {
  const meta = Array.isArray(msg.lineMeta) ? msg.lineMeta : [];
  return {
    success: true,
    translationsKeyed: meta.map((m, i) => ({
      id: m.requestId,
      text: texts[i]
    }))
  };
}
const fs = require("fs");
const path = require("path");

const storageData = {};
let messageHandler = null;
let settingsListener = null;

global.location = { pathname: "/episodes/character-test" };

global.chrome = {
  runtime: {
    id: "test-extension-id",
    sendMessage: (msg, callback) => {
      if (typeof messageHandler === "function") {
        return messageHandler(msg, callback);
      }
      const res = buildKeyedRpcResponse(msg, (t) => `[訳] ${t}`);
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
          for (const name of key) res[name] = storageData[name];
          return res;
        }
        return { ...storageData };
      },
      set: async (obj) => {
        Object.assign(storageData, obj);
      }
    },
    onChanged: {
      addListener: (fn) => {
        settingsListener = fn;
      }
    }
  }
};

const content = require("../content.js");
const modDir = path.resolve(__dirname, "..");

let passedCount = 0;
let failedCount = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function installDocument() {
  const elements = {};
  global.document = {
    getElementById(id) {
      return elements[id] || null;
    },
    createElement() {
      const el = {
        id: "",
        className: "",
        innerHTML: "",
        style: { setProperty() {} },
        appendChild() {},
        classList: { add() {} }
      };
      Object.defineProperty(el, "textContent", {
        configurable: true,
        set(val) {
          el._text = String(val);
          el.innerHTML = el._text
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
        },
        get() {
          return el._text || "";
        }
      });
      return el;
    },
    body: {
      appendChild(el) {
        if (el && el.id) elements[el.id] = el;
      }
    }
  };
  const container = global.document.createElement("div");
  container.id = "sp-subtitle-container";
  elements[container.id] = container;
  return container;
}

function videoOf(cues) {
  const list = cues.map((cue, index) => ({
    ...cue,
    id: cue.id || `test-cue-${index}`,
    startTime: typeof cue.startTime === "number" ? cue.startTime : 0,
    endTime: typeof cue.endTime === "number" ? cue.endTime : 5
  }));
  return {
    currentTime: 1,
    textTracks: [{ mode: "hidden", cues: list, activeCues: list }]
  };
}

function overlayHtml() {
  const container = global.document.getElementById("sp-subtitle-container");
  assert.ok(container, "字幕コンテナがあること");
  return container.innerHTML;
}

async function test(title, fn) {
  try {
    content._resetState();
    content._setState({
      userSettings: {
        engine: "gemini",
        gemini_key: "TEST_KEY",
        gemini_model: "gemini-flash-latest",
        style: "kotera",
        display_mode: "japanese_only",
        show_notifications: false,
        mask_kenny_mumble: true
      }
    });
    for (const key of Object.keys(storageData)) delete storageData[key];
    messageHandler = null;
    installDocument();
    await fn();
    console.log(`  [PASS] ${title}`);
    passedCount++;
  } catch (err) {
    console.error(`  [FAIL] ${title}`);
    console.error(err);
    failedCount++;
  }
}

async function runAllTests() {
  console.log("=== South Park AI Translate Mod - Character Cue Test Suite ===\n");

  await test("1. cue.voice から話者を取る", async () => {
    assert.strictEqual(content.extractSpeaker("Hello", "Kenny"), "Kenny");
    assert.strictEqual(content.extractSpeaker("Hello", " Cartman "), "Cartman");
  });

  await test("2. vタグから話者を取る", async () => {
    assert.strictEqual(content.extractSpeaker("<v Kenny>Yo", ""), "Kenny");
    assert.strictEqual(content.extractSpeaker("<v Kenny>Yo", undefined), "Kenny");
  });

  await test("3. vタグの Cartman を話者にする", async () => {
    assert.strictEqual(content.extractSpeaker("<v Cartman>Hello", undefined), "Cartman");
  });

  await test("4. 話者情報がないテキストは不明のまま", async () => {
    assert.strictEqual(content.extractSpeaker("Hello", undefined), null);
    assert.strictEqual(content.extractSpeaker("Hello", ""), null);
  });

  await test("5. 空の字幕は話者不明", async () => {
    assert.strictEqual(content.extractSpeaker("", undefined), null);
    assert.strictEqual(content.extractSpeaker("", ""), null);
  });

  await test("6. 本文の Cartman や Eric、I/my/me だけでは話者にしない", async () => {
    assert.strictEqual(
      content.extractSpeaker("Cartman told Eric that I want my hat", undefined),
      null
    );
    assert.strictEqual(content.extractSpeaker("I my me", ""), null);
    assert.strictEqual(content.extractSpeaker("Eric!", null), null);
  });

  await test("7. 複数話者と voice と vタグの不一致は単一話者にしない", async () => {
    assert.strictEqual(content.extractSpeaker("<v Stan>Hi <v Kenny>mph", null), null);
    assert.strictEqual(content.extractSpeaker("<v Stan>Hi <v Kenny>mph", "Kenny"), null);
    assert.strictEqual(content.extractSpeaker("<v Cartman>Hey", "Kyle"), null);
    assert.strictEqual(content.extractSpeaker("<v Cartman>Hey", "Cartman"), "Cartman");
  });

  await test("8. 明示的なカートマンの「あたし」だけを「おいら」にする", async () => {
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしの部屋", "Cartman", { maskKenny: false }),
      "おいらの部屋"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしの部屋", "Stan", { maskKenny: false }),
      "あたしの部屋"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしの部屋", null, { maskKenny: false }),
      "あたしの部屋"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("部屋へ行く", "Cartman", { maskKenny: false }),
      "部屋へ行く"
    );
    assert.strictEqual(content.fixCartmanPronoun("あたしだ", true), "おいらだ");
    assert.strictEqual(content.fixCartmanPronoun("あたしだ", false), "あたしだ");
  });

  await test("9. 翻訳結果は元の行と話者に対応し、カートマンだけ補正する", async () => {
    const session = content.switchEpisodeSession("/episodes/cartman", "kotera");
    let seen = null;
    messageHandler = (msg, callback) => {
      seen = msg.texts;
      const res = keyedFromList(msg, ["あたしの部屋", "エリックはあたしの友達"]);
      if (callback) callback(res);
      return Promise.resolve(res);
    };

    content.enqueueBatch([
      { text: "Respect my authority", speaker: "Cartman", multiSpeaker: false },
      { text: "Eric is annoying", speaker: "Stan", multiSpeaker: false }
    ], session);
    await delay(40);

    assert.deepStrictEqual(seen, [
      "[Cartman] Respect my authority",
      "[Stan] Eric is annoying"
    ]);
    assert.strictEqual(
      content.resolveStoredTranslation({ text: "Respect my authority", speaker: "Cartman", multiSpeaker: false }, "kotera"),
      "おいらの部屋"
    );
    assert.strictEqual(
      content.resolveStoredTranslation({ text: "Eric is annoying", speaker: "Stan", multiSpeaker: false }, "kotera"),
      "エリックはあたしの友達"
    );
    assert.strictEqual(
      content._getState().translatedMap.has("[Cartman] Respect my authority"),
      false
    );
  });

  await test("10. 別話者が Eric に言及しても一人称を補正しない", async () => {
    const session = content.switchEpisodeSession("/episodes/stan", "kotera");
    messageHandler = (msg, callback) => {
      const res = keyedFromList(msg, ["エリック、あたしは知ってる"]);
      if (callback) callback(res);
      return Promise.resolve(res);
    };
    content.enqueueBatch([{ text: "Eric, I know that", speaker: "Sharon", multiSpeaker: false }], session);
    await delay(40);
    assert.strictEqual(
      content.resolveStoredTranslation({ text: "Eric, I know that", speaker: "Sharon", multiSpeaker: false }, "kotera"),
      "エリック、あたしは知ってる"
    );
  });

  await test("11. 話者不明の訳文は補正しない", async () => {
    const session = content.switchEpisodeSession("/episodes/unknown", "kotera");
    messageHandler = (msg, callback) => {
      const res = keyedFromList(msg, ["あたしはカートマンを見た"]);
      if (callback) callback(res);
      return Promise.resolve(res);
    };
    content.enqueueBatch(["Cartman walked by"], session);
    await delay(40);
    assert.strictEqual(content.extractSpeaker("Cartman walked by", undefined), null);
    assert.strictEqual(
      content.resolveStoredTranslation({ text: "Cartman walked by", speaker: null, multiSpeaker: false }, "kotera"),
      "あたしはカートマンを見た"
    );
  });

  await test("12. 明示的なケニーの表示だけをマスクする", async () => {
    const kennyCue = { id: "kenny-12", text: "<v Kenny>hello there", voice: "Kenny", startTime: 0, endTime: 5 };
    const kennyLine = content.cueLineMeta(kennyCue);
    content.storeTranslationResult(kennyLine, "やあ、あたしだ", "kotera");
    const video = videoOf([kennyCue]);
    content.renderActiveSubtitles(video);
    assert.ok(overlayHtml().includes("(もごもご…)"));
    assert.strictEqual(content.resolveStoredTranslation(kennyLine, "kotera"), "やあ、あたしだ");
  });

  await test("13. 他話者の mumble はマスクしない", async () => {
    const stanCue = { id: "stan-13", text: "<v Stan>I mumble sometimes", voice: "Stan", startTime: 0, endTime: 5 };
    const stanLine = content.cueLineMeta(stanCue);
    content.storeTranslationResult(stanLine, "ぶつぶつ言うな", "kotera");
    const video = videoOf([stanCue]);
    content.renderActiveSubtitles(video);
    const html = overlayHtml();
    assert.ok(html.includes("ぶつぶつ言うな"));
    assert.ok(!html.includes("(もごもご…)"));
  });

  await test("14. 話者不明の mumble はマスクしない", async () => {
    const rawUnknown = { id: "unk-14", text: "He mumbles", startTime: 0, endTime: 5 };
    const unknownCue = content.cueLineMeta(rawUnknown);
    content.storeTranslationResult(unknownCue, "彼はぶつぶつ言っている", "kotera");
    const video = videoOf([rawUnknown]);
    content.renderActiveSubtitles(video);
    const html = overlayHtml();
    assert.ok(html.includes("彼はぶつぶつ言っている"));
    assert.ok(!html.includes("(もごもご…)"));
  });

  function kennyMphItem() {
    return {
      text: "mph mph",
      speaker: "Kenny",
      multiSpeaker: false,
      cueId: "kenny-mph",
      start: 0,
      end: 5
    };
  }
  function kennyMphKey() {
    return content.buildTranslationLookupKey(kennyMphItem(), "kotera");
  }

  await test("15. マスクOFFで保存済みの翻訳を表示する", async () => {
    content._setState({ userSettings: { mask_kenny_mumble: false } });
    const kennyRaw = { id: "kenny-15", text: "<v Kenny>mph mph", voice: "Kenny", startTime: 0, endTime: 5 };
    const kennyCueLine = content.cueLineMeta(kennyRaw);
    content.storeTranslationResult(kennyCueLine, "下品な訳", "kotera");
    const video = videoOf([kennyRaw]);
    content.renderActiveSubtitles(video);
    const html = overlayHtml();
    assert.ok(html.includes("下品な訳"));
    assert.ok(!html.includes("(もごもご…)"));
  });

  await test("16. マスクON/OFFでキャッシュの翻訳は変わらない", async () => {
    const session = content.switchEpisodeSession("/episodes/kenny", "kotera");
    messageHandler = (msg, callback) => {
      const res = keyedFromList(msg, ["下品なケニーの訳"]);
      if (callback) callback(res);
      return Promise.resolve(res);
    };
    content.enqueueBatch([kennyMphItem()], session);
    await delay(40);
    assert.strictEqual(content.resolveStoredTranslation(kennyMphItem(), "kotera"), "下品なケニーの訳");

    const kennyRaw16 = { id: "kenny-mph", text: "<v Kenny>mph mph", voice: "Kenny", startTime: 0, endTime: 5 };
    const video = videoOf([kennyRaw16]);
    content.renderActiveSubtitles(video);
    assert.ok(overlayHtml().includes("(もごもご…)"));
    assert.strictEqual(content.resolveStoredTranslation(kennyMphItem(), "kotera"), "下品なケニーの訳");

    await delay(1100);
    let saved = storageData[session.cacheKey];
    const cacheKey = content.buildTranslationLookupKey(kennyMphItem(), "kotera");
    assert.strictEqual(saved.lines[cacheKey].trans, "下品なケニーの訳");

    content._setState({ userSettings: { mask_kenny_mumble: false } });
    content.renderActiveSubtitles(video);
    const html = overlayHtml();
    assert.ok(html.includes("下品なケニーの訳"));
    assert.ok(!html.includes("(もごもご…)"));
    await delay(1100);
    saved = storageData[session.cacheKey];
    assert.strictEqual(saved.lines[cacheKey].trans, "下品なケニーの訳");
    assert.strictEqual(content.resolveStoredTranslation(kennyMphItem(), "kotera"), "下品なケニーの訳");
  });

  await test("17. 設定変更を視聴ページの表示へ反映する", async () => {
    assert.strictEqual(typeof settingsListener, "function");
    const kennyRaw = { id: "kenny-mph", text: "<v Kenny>mph mph", voice: "Kenny", startTime: 0, endTime: 5 };
    const kennyCueLine = content.cueLineMeta(kennyRaw);
    content.storeTranslationResult(kennyCueLine, "下品な訳", "kotera");
    const video = videoOf([kennyRaw]);
    content._setState({ currentVideo: video });
    content.renderActiveSubtitles(video);
    assert.ok(overlayHtml().includes("(もごもご…)"));

    settingsListener({
      mask_kenny_mumble: { oldValue: true, newValue: false }
    }, "local");

    const html = overlayHtml();
    assert.strictEqual(content._getState().userSettings.mask_kenny_mumble, false);
    assert.ok(html.includes("下品な訳"));
    assert.ok(!html.includes("(もごもご…)"));
    assert.strictEqual(content.resolveStoredTranslation(kennyMphItem(), "kotera"), "下品な訳");
  });

  await test("18. 保存済みのマスク設定 false を初期値で上書きしない", async () => {
    content._resetState();
    const storedOff = content.applyStoredSettings({ mask_kenny_mumble: false, style: "kotera" });
    assert.strictEqual(storedOff.mask_kenny_mumble, false);
    assert.strictEqual(content._getState().userSettings.mask_kenny_mumble, false);

    content._resetState();
    const missing = content.applyStoredSettings({ style: "kotera" });
    assert.strictEqual(missing.mask_kenny_mumble, true);

    content._resetState();
    const explicitOn = content.applyStoredSettings({ mask_kenny_mumble: true });
    assert.strictEqual(explicitOn.mask_kenny_mumble, true);
  });

  await test("19. 複数話者の cue で他話者を補正せずマスクしない", async () => {
    const raw = "<v Cartman>Shut up <v Kyle>No way";
    assert.strictEqual(content.extractSpeaker(raw, "Cartman"), null);
    const cleaned = content.cleanText(raw);
    const translated = "あたしは黙れ。僕は嫌だ。";
    const multiRaw = { id: "multi-19", text: raw, voice: "Cartman", startTime: 0, endTime: 5 };
    const multiLine = content.cueLineMeta(multiRaw);
    content.storeTranslationResult(multiLine, translated, "kotera");
    const video = videoOf([multiRaw]);
    content.renderActiveSubtitles(video);
    const html = overlayHtml();
    assert.ok(html.includes("あたしは黙れ。僕は嫌だ。"));
    assert.ok(!html.includes("おいら"));
    assert.ok(!html.includes("(もごもご…)"));
    assert.strictEqual(
      content.applyCharacterPostprocess(translated, null, { maskKenny: true }),
      translated
    );
  });

  await test("20. 古いセッションの応答はキャラクター処理後も反映されない", async () => {
    let release = null;
    let sent = null;
    messageHandler = (msg, callback) => new Promise((resolve) => {
      sent = msg.texts;
      release = () => {
        const res = keyedFromList(msg, ["あたしは最強だ"]);
        if (callback) callback(res);
        resolve(res);
      };
    });

    const sessionA = content.switchEpisodeSession("/episodes/old", "kotera");
    content.enqueueBatch([{ text: "Respect my authority", speaker: "Cartman", multiSpeaker: false }], sessionA);
    assert.deepStrictEqual(sent, ["[Cartman] Respect my authority"]);
    assert.ok(release);

    const sessionB = content.switchEpisodeSession("/episodes/new", "kotera");
    release();
    await delay(40);
    await delay(1100);

    const state = content._getState();
    assert.strictEqual(state.currentSession.id, sessionB.id);
    assert.strictEqual(
      content.hasStoredTranslation({ text: "Respect my authority", speaker: "Cartman", multiSpeaker: false }, "kotera"),
      false
    );
    for (const entry of state.translatedCueMap.values()) {
      const value = entry && entry.trans;
      assert.ok(!String(value).includes("おいら"));
      assert.ok(!String(value).includes("あたしは最強だ"));
    }
    for (const value of Object.values(storageData)) {
      if (!value || typeof value !== "object") continue;
      assert.strictEqual(value["Respect my authority"], undefined);
    }
  });

  await test("21. 話者不明でも翻訳処理を継続する", async () => {
    const session = content.switchEpisodeSession("/episodes/plain", "kotera");
    let seen = null;
    messageHandler = (msg, callback) => {
      seen = msg.texts;
      const res = keyedFromList(msg, ["あとでな"]);
      if (callback) callback(res);
      return Promise.resolve(res);
    };
    const plain = { text: "See you later", speaker: null, multiSpeaker: false };
    content.enqueueBatch([plain], session);
    await delay(40);
    assert.deepStrictEqual(seen, ["See you later"]);
    assert.strictEqual(content.resolveStoredTranslation(plain, "kotera"), "あとでな");
    assert.strictEqual(content._getState().inFlightTexts.has(content.translationInflightKey(plain, "kotera")), false);
  });

  await test("22. 小寺プロンプトへ定型表現と文脈継続を足し、他スタイルは残す", async () => {
    const bg = fs.readFileSync(path.join(modDir, "background.js"), "utf8");
    const koteraStart = bg.indexOf('if (style === "kotera")');
    const extremeStart = bg.indexOf('} else if (style === "extreme")');
    assert.ok(koteraStart >= 0 && extremeStart > koteraStart);
    const kotera = bg.slice(koteraStart, extremeStart);
    assert.ok(bg.includes("KOTERA_CHARACTER_VOICE"));
    assert.ok(bg.includes("collectSpeakersForProfileGuide"));
    assert.ok(bg.includes("一人称は「おいら」だけ"));
    assert.ok(bg.includes("C. 人物の口調"));
    assert.ok(bg.includes("話者不明（speaker=不明"));
    assert.ok(bg.includes("I/my/me"));
    assert.ok(bg.includes("【スタイル：超過激・無修正ネットスラングモード】"));
    assert.ok(bg.includes("【スタイル：直訳・英語学習重視モード】"));
    assert.ok(bg.includes("const CHUNK_SIZE = 60;"));
    assert.ok(!bg.includes("CHUNK_OVERLAP"));
  });

  await test("23. ケニーマスクの表示名と未設定時ONを保つ", async () => {
    const popupJs = fs.readFileSync(path.join(modDir, "popup.js"), "utf8");
    const popupHtml = fs.readFileSync(path.join(modDir, "popup.html"), "utf8");
    assert.ok(popupHtml.includes("ケニーのセリフをマスク化する"));
    assert.ok(popupHtml.includes('id="mask_kenny_mumble" checked'));
    assert.ok(popupHtml.includes("話者としてケニーと判定できた発話は、すべて"));
    assert.ok(!popupHtml.includes("もごもご発声だけ"));
    assert.ok(popupJs.includes("mask_kenny_mumble !== false"));
    assert.ok(popupJs.includes("mask_kenny_mumble: maskKennyMumble"));
    assert.ok(popupJs.includes("show_notifications: showNotifications"));
    assert.ok(popupJs.includes("style: style"));
    assert.strictEqual(content._getState().userSettings.mask_kenny_mumble, true);
  });

  console.log(`\n=== Test Results: ${passedCount} passed, ${failedCount} failed ===`);
  if (failedCount > 0) process.exit(1);
}

runAllTests().catch((err) => {
  console.error("Unhandled test suite error:", err);
  process.exit(1);
});
