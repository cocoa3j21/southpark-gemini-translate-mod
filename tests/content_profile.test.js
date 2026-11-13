/**
 * 口調プロファイルの本体検証。
 * プロンプトへ渡す指示を確認する。翻訳文の自然さまでは判定しない。
 * 有料APIは呼ばない。
 */

const assert = require("assert");
const { buildKeyedRpcResponse } = require("./helpers/keyed_rpc_response.js");

function keyedFromList(msg, texts) {
  const meta = Array.isArray(msg.lineMeta) ? msg.lineMeta : [];
  return {
    success: true,
    translationsKeyed: meta.map((m, i) => ({ id: m.requestId, text: texts[i] }))
  };
}

const storageData = {};
let messageHandler = null;

global.location = { pathname: "/episodes/profile-test" };

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: (msg, callback) => {
      if (typeof messageHandler === "function") return messageHandler(msg, callback);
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
    onChanged: { addListener: () => {} }
  }
};

const content = require("../content.js");
const bg = require("../background.js");

let passedCount = 0;
let failedCount = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  console.log("=== South Park AI Translate Mod - Speech Profile Test Suite ===\n");

  await test("1. キャラクター固有指定が既定プロファイルより優先される", async () => {
    const cartman = bg.resolveSpeechProfile("Cartman");
    const stan = bg.resolveSpeechProfile("Stan");
    const wendy = bg.resolveSpeechProfile("Wendy");
    assert.strictEqual(cartman.priority, "explicit");
    assert.strictEqual(cartman.firstPerson, "おいら");
    assert.ok(cartman.explicit.includes("おいら"));
    assert.strictEqual(stan.priority, "profile");
    assert.strictEqual(stan.firstPerson, "オレ");
    assert.strictEqual(stan.explicit, null);
    assert.strictEqual(wendy.priority, "explicit");
    assert.strictEqual(wendy.firstPerson, "あたし");
    assert.ok(wendy.explicit.includes("オレ"));
    assert.strictEqual(wendy.tendency, "中立");
    assert.ok(cartman.priority !== stan.priority);
  });

  await test("2. 口調情報が字幕IDごとの行に対応する", async () => {
    const wendy = content.cueLineMeta({
      id: "cue-wendy",
      voice: "Wendy",
      text: "<v Wendy>I am done."
    });
    const stan = content.cueLineMeta({
      id: "cue-stan",
      voice: "Stan",
      text: "<v Stan>I know."
    });
    assert.strictEqual(wendy.speaker, "Wendy");
    assert.strictEqual(wendy.cueId, "cue-wendy");
    assert.strictEqual(stan.speaker, "Stan");
    const lines = bg.alignLineMeta(
      [`[${wendy.speaker}] ${wendy.text}`, `[${stan.speaker}] ${stan.text}`],
      [
        { id: wendy.cueId, speaker: wendy.speaker },
        { id: stan.cueId, speaker: stan.speaker }
      ]
    );
    assert.strictEqual(lines[0].id, "cue-wendy");
    assert.strictEqual(lines[0].firstPerson, "あたし");
    assert.strictEqual(lines[1].id, "cue-stan");
    assert.strictEqual(lines[1].firstPerson, "オレ");
    const prompt = bg.buildTranslationPrompt("SYSTEM", [
      `[${wendy.speaker}] ${wendy.text}`,
      `[${stan.speaker}] ${stan.text}`
    ], [
      { id: wendy.cueId, speaker: wendy.speaker },
      { id: stan.cueId, speaker: stan.speaker }
    ], true);
    const wendyAt = prompt.indexOf("id=cue-wendy");
    const stanAt = prompt.indexOf("id=cue-stan");
    assert.ok(wendyAt >= 0 && stanAt > wendyAt);
    assert.ok(prompt.indexOf("firstPerson=あたし") < prompt.indexOf("firstPerson=オレ"));
  });

  await test("3. 複数話者の口調が混線しない", async () => {
    const lines = bg.alignLineMeta(
      ["[Wendy] I am angry at Cartman.", "[Kyle] I am angry too."],
      [
        { id: "w", speaker: "Wendy" },
        { id: "k", speaker: "Kyle" }
      ]
    );
    assert.strictEqual(lines[0].speaker, "Wendy");
    assert.strictEqual(lines[0].firstPerson, "あたし");
    assert.ok(lines[0].explicit.includes("怒っても"));
    assert.strictEqual(lines[1].speaker, "Kyle");
    assert.strictEqual(lines[1].firstPerson, "僕");
    assert.ok(!lines[1].explicit.includes("あたし"));
  });

  await test("4. 話者不明は中立の指示になる", async () => {
    const unknown = bg.resolveSpeechProfile(null);
    assert.strictEqual(unknown.priority, "neutral");
    assert.strictEqual(unknown.firstPerson, null);
    assert.strictEqual(unknown.tendency, "中立");
    const named = bg.resolveSpeechProfile("Chef");
    assert.strictEqual(named.priority, "neutral");
    assert.strictEqual(named.firstPerson, null);
    const block = bg.formatSpeechDirectiveBlock(
      ["I am finished."],
      [{ id: "cue-unknown", speaker: null }]
    );
    assert.ok(block.includes("speaker=不明"));
    assert.ok(block.includes("priority=neutral"));
    assert.ok(block.includes("firstPerson=省略"));
    assert.ok(block.includes("id=cue-unknown"));
    const guide = bg.formatSpeechProfileGuide();
    assert.ok(guide.includes("不明なら D. 話者不明ルール"));
    assert.ok(guide.includes("話者不明にはプロファイルを当てない"));
    assert.ok(block.includes(bg.NEUTRAL_LINE_NOTE));
    assert.ok(!block.includes("Hey, Stan."));
  });

  await test("5. 他人の名前への言及だけではプロファイルが変わらない", async () => {
    const line = content.cueLineMeta({
      id: "cue-body",
      text: "Wendy told Eric and Cartman that I am mad."
    });
    assert.strictEqual(line.speaker, null);
    const aligned = bg.alignLineMeta(
      [line.text],
      [{ id: line.cueId, speaker: line.speaker }]
    );
    assert.strictEqual(aligned[0].priority, "neutral");
    assert.strictEqual(aligned[0].firstPerson, null);
    assert.notStrictEqual(aligned[0].speaker, "Wendy");
    assert.notStrictEqual(aligned[0].speaker, "Cartman");
    const wendyMentions = bg.alignLineMeta(
      ["[Wendy] Cartman is wrong."],
      [{ id: "w2", speaker: "Wendy" }]
    );
    assert.strictEqual(wendyMentions[0].speaker, "Wendy");
    assert.strictEqual(wendyMentions[0].firstPerson, "あたし");
  });

  await test("6. カートマン補正とケニーマスクを維持する", async () => {
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしの番", "Cartman", { maskKenny: false }),
      "おいらの番"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしの番", "Wendy", { maskKenny: false }),
      "あたしの番"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("下品な訳", "Kenny", { maskKenny: true }),
      "(もごもご…)"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("下品な訳", "Kenny", { maskKenny: false }),
      "下品な訳"
    );
  });

  await test("7. 古いセッションの応答は口調情報付きでも反映されない", async () => {
    let release = null;
    let sent = null;
    messageHandler = (msg, callback) => new Promise((resolve) => {
      sent = msg;
      release = () => {
        const res = keyedFromList(msg, ["オレは終わりだ"]);
        if (callback) callback(res);
        resolve(res);
      };
    });
    const sessionA = content.switchEpisodeSession("/episodes/old-profile", "kotera");
    content.enqueueBatch([{
      text: "I am done.",
      speaker: "Wendy",
      cueId: "s1e11-wendy"
    }], sessionA);
    assert.deepStrictEqual(sent.texts, ["[Wendy] I am done."]);
    assert.strictEqual(sent.lineMeta.length, 1);
    assert.strictEqual(sent.lineMeta[0].id, "s1e11-wendy");
    assert.ok(sent.lineMeta[0].requestId);
    assert.strictEqual(sent.lineMeta[0].speaker, "Wendy");
    assert.strictEqual(sent.lineMeta[0].multiSpeaker, false);
    assert.strictEqual(sent.style, "kotera");
    const sessionB = content.switchEpisodeSession("/episodes/new-profile", "kotera");
    release();
    await delay(40);
    const state = content._getState();
    assert.strictEqual(state.currentSession.id, sessionB.id);
    assert.strictEqual(
      content.hasStoredTranslation({
        text: "I am done.",
        speaker: "Wendy",
        multiSpeaker: false,
        cueId: "s1e11-wendy"
      }, "kotera"),
      false
    );
  });

  await test("8. 口調表は Gemini の小寺陽子風だけで翻訳指示に入る", async () => {
    assert.strictEqual(bg.speechProfileApplies("gemini", "kotera"), true);
    assert.strictEqual(bg.speechProfileApplies("gemini", "extreme"), false);
    assert.strictEqual(bg.speechProfileApplies("gemini", "literal"), false);
    assert.strictEqual(bg.speechProfileApplies("deepl", "kotera"), false);
    const meta = [{ id: "cue-wendy", speaker: "Wendy" }];
    const texts = ["[Wendy] I am done."];
    const kotera = bg.buildTranslationPrompt("SYSTEM", texts, meta, true);
    const extreme = bg.buildTranslationPrompt("SYSTEM", texts, meta, false);
    assert.ok(kotera.includes("id=cue-wendy"));
    assert.ok(kotera.includes("firstPerson=あたし"));
    assert.ok(kotera.includes("【本バッチで口調プロファイルを適用する話者】Wendy"));
    assert.ok(!kotera.includes("- Stan:"));
    assert.ok(!extreme.includes("id=cue-wendy"));
    assert.ok(!extreme.includes("firstPerson=あたし"));
    const guide = bg.formatSpeechProfileGuide();
    assert.ok(guide.includes("Wendy"));
    assert.ok(guide.includes("確認済み話者の行のみ"));
    assert.ok(!guide.includes("性別・キャラクターを的確に判別"));
  });

  await test("9. speaker=null でも中立訳の指示が翻訳要求へ入る", async () => {
    const preamble = `${bg.KOTERA_SUBTITLE_STYLE}\n${bg.UNKNOWN_SPEAKER_RULES}`;
    const prompt = bg.buildTranslationPrompt(preamble, [
      "We should go on a cruise or something."
    ], [{ id: "cue-s1e11", speaker: null }], true);
    assert.ok(prompt.includes("speaker=不明"));
    assert.ok(prompt.includes("priority=neutral"));
    assert.ok(prompt.includes(bg.UNKNOWN_SPEAKER_RULES));
    assert.ok(prompt.includes("一人称・呼びかけ・語尾"));
    assert.ok(prompt.includes("敬語化・無感情化・罵倒や冗談の削除ではない"));
    assert.ok(!prompt.includes("[Wendy]"));
    assert.ok(!prompt.includes("【口調プロファイル"));
  });

  await test("10. koteraスタイルと中立指示が矛盾しない", async () => {
    const fs = require("fs");
    const path = require("path");
    const bgSrc = fs.readFileSync(path.join(__dirname, "../background.js"), "utf8");
    const koteraStart = bgSrc.indexOf('if (style === "kotera")');
    const extremeStart = bgSrc.indexOf('} else if (style === "extreme")');
    const kotera = bgSrc.slice(koteraStart, extremeStart);
    assert.ok(bgSrc.includes("KOTERA_PURPOSE"));
    assert.ok(kotera.includes("UNKNOWN_SPEAKER_RULES"));
    assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("前後行と同一人物とは限らない"));
    assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("男性キャラの口調を既定にしない"));
    assert.ok(bg.UNKNOWN_SPEAKER_RULES.includes("スタン、あのね"));
    assert.ok(bgSrc.includes("collectSpeakersForProfileGuide"));
    assert.ok(bgSrc.includes("formatSpeechProfileGuide(speakers)"));
    assert.ok(!kotera.includes("${formatSpeechProfileGuide()}"));
    assert.ok(!kotera.includes("文脈や話者名（Sharon, Randy, Cartman, Sheila, Wendy等）から話者の性別・キャラクターを的確に判別"));
    const prompt = bg.buildTranslationPrompt(`${kotera}\n${bg.UNKNOWN_SPEAKER_RULES}`, [
      "We should go on a cruise or something."
    ], [{ id: "n", speaker: null }], true);
    assert.ok(bgSrc.includes(bg.KOTERA_SUBTITLE_STYLE));
    assert.ok(bgSrc.indexOf(bg.KOTERA_SUBTITLE_STYLE) < koteraStart);
    assert.ok(prompt.includes(bg.NEUTRAL_LINE_NOTE));
  });

  await test("11. 明示的な話者プロファイルが維持される", async () => {
    const prompt = bg.buildTranslationPrompt("SYSTEM", [
      "[Wendy] I am done.",
      "[Cartman] Respect my authority."
    ], [
      { id: "w", speaker: "Wendy" },
      { id: "c", speaker: "Cartman" }
    ], true);
    assert.ok(prompt.includes("speaker=Wendy"));
    assert.ok(prompt.includes("firstPerson=あたし"));
    assert.ok(prompt.includes("speaker=Cartman"));
    assert.ok(prompt.includes("firstPerson=おいら"));
    assert.ok(prompt.includes("一人称は「おいら」だけ"));
    assert.ok(prompt.includes("【本バッチで口調プロファイルを適用する話者】"));
    assert.ok(!prompt.includes("- Butters:"));
    const wendy = bg.resolveSpeechProfile("Wendy");
    const cartman = bg.resolveSpeechProfile("Cartman");
    assert.strictEqual(wendy.firstPerson, "あたし");
    assert.strictEqual(cartman.firstPerson, "おいら");
  });

  await test("12. カートマン補正・ケニーマスクを壊さない", async () => {
    assert.strictEqual(
      content.applyCharacterPostprocess("あたしだぜ", "Cartman", { maskKenny: false }),
      "おいらだぜ"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("オレたち、クルーズにでも行こうぜ。", null, { maskKenny: false }),
      "オレたち、クルーズにでも行こうぜ。"
    );
    assert.strictEqual(
      content.applyCharacterPostprocess("下品", "Kenny", { maskKenny: true }),
      "(もごもご…)"
    );
  });

  await test("13. 話者不明の優先順位と対比例が要求へ入る", async () => {
    const preamble = `${bg.KOTERA_SUBTITLE_STYLE}\n${bg.UNKNOWN_SPEAKER_RULES}`;
    const prompt = bg.buildTranslationPrompt(preamble, [
      "We should go on a cruise or something."
    ], [{ id: "cue-s1e11", speaker: null }], true);
    assert.ok(prompt.includes("話者不明ルールをキャラクター辞書より優先"));
    assert.ok(prompt.includes("Stan, you know"));
    assert.ok(prompt.includes("スタン、あのね"));
    assert.ok(prompt.includes("行こうぜ"));
    assert.ok(prompt.includes("クルーズにでも行こうよ"));
    assert.ok(prompt.includes("priority=neutral"));
    assert.ok(prompt.includes("話者不明ルールをキャラクター辞書より優先"));
    assert.ok(!prompt.includes("speaker=Cartman"));
    assert.ok(prompt.includes("firstPerson=省略"));
    assert.ok(!prompt.includes("【本バッチで口調プロファイルを適用する話者】"));
  });

  await test("14. 明示的話者のプロファイルは維持される", async () => {
    const prompt = bg.buildTranslationPrompt("SYSTEM", [
      "[Cartman] Respect my authority.",
      "We should go on a cruise or something."
    ], [
      { id: "c", speaker: "Cartman" },
      { id: "n", speaker: null }
    ], true);
    assert.ok(prompt.includes("speaker=Cartman"));
    assert.ok(prompt.includes("firstPerson=おいら"));
    assert.ok(prompt.includes(bg.NEUTRAL_LINE_NOTE));
  });

  await test("15. 既存キャッシュは無断で変更されない", async () => {
    const orig = "We should go on a cruise or something.";
    const cached = "オレたち、クルーズにでも行こうぜ。";
    const key = "sp_cache_%2Fepisodes%2Fs1e11_kotera";
    storageData[key] = { [orig]: cached };
    const before = JSON.stringify(storageData[key]);
    bg.buildTranslationPrompt("SYSTEM", [orig], [{ id: "cue", speaker: null }], true);
    content.applyCharacterPostprocess(cached, null, { maskKenny: false });
    assert.strictEqual(JSON.stringify(storageData[key]), before);
    assert.strictEqual(storageData[key][orig], cached);
  });


  console.log(`\n=== Test Results: ${passedCount} passed, ${failedCount} failed ===`);
  if (failedCount > 0) process.exit(1);
}

runAllTests().catch((err) => {
  console.error("Unhandled test suite error:", err);
  process.exit(1);
});
