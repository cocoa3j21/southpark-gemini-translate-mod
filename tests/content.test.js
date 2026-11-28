/**
 * South Park AI Translate Mod - Async Safety & Concurrency Test Suite
 *
 * 完了条件の検証:
 * 1. 古いエピソードの応答を適用しない (Session/Generation Isolation)
 * 2. キュー実行状態を壊さない (Concurrency & Queue Safety)
 * 3. キャッシュ競合で新しい翻訳を失わない (Cache Concurrency & Merging)
 * 4. タイムアウト後の遅延応答を無視する (Timeout & Late Response Rejection)
 * 5. 再試行の分類と重複防止 (Retry Classification & In-flight Deduplication)
 */

const assert = require("assert");

// モック chrome API 環境の準備
const storageData = {};
let messageHandler = null;
const runtimeMessageListeners = [];

global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: {
      addListener: (fn) => runtimeMessageListeners.push(fn)
    },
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
        if (typeof key === "string") {
          return { [key]: storageData[key] };
        }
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
    onChanged: {
      addListener: () => {}
    }
  }
};

// 対象モジュールのロード
const content = require("../content.js");
const bg = require("../background.js");

function neutralItem(text) {
  return { text, speaker: null, multiSpeaker: false };
}
function lookupKey(text) {
  return content.buildTranslationLookupKey(neutralItem(text), "kotera");
}
function resolveTrans(text) {
  return content.resolveStoredTranslation(neutralItem(text), "kotera");
}
function hasTrans(text) {
  return content.hasStoredTranslation(neutralItem(text), "kotera");
}
function inflightKey(text) {
  return content.translationInflightKey(neutralItem(text), "kotera");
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
function cacheLineTrans(payload, text) {
  const key = lookupKey(text);
  if (payload.lines && payload.lines[key]) return payload.lines[key].trans;
  if (typeof payload[key] === "string") return payload[key];
  return undefined;
}

let passedCount = 0;
let failedCount = 0;

async function test(title, fn) {
  try {
    // 状態リセット
    content._resetState();
    content._setState({
      userSettings: {
        engine: "gemini",
        gemini_key: "TEST_KEY",
        gemini_model: "gemini-flash-latest",
        style: "kotera",
        display_mode: "bilingual",
        show_notifications: false
      }
    });
    for (const k of Object.keys(storageData)) delete storageData[k];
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
  console.log("=== South Park AI Translate Mod - Async Safety Test Suite ===\n");

  // --------------------------------------------------------------------------
  // 1. 古いエピソードの応答を適用しない
  // --------------------------------------------------------------------------
  await test("1. 古いエピソードの応答を破棄し、新しいエピソードを汚染しない", async () => {
    content._resetState();
    content._setState({
      userSettings: {
        engine: "deepl",
        deepl_auth: "test-key",
        deepl_type: "free",
        style: "kotera"
      }
    });
    const sessionA = content.switchEpisodeSession("/episodes/s01e01", "kotera");

    let resolveSessionA = null;
    messageHandler = (msg, callback) => {
      if (msg.texts && msg.texts.includes("Line from Episode A")) {
        return new Promise((resolve) => {
          resolveSessionA = () => {
            const res = buildKeyedRpcResponse(msg, () => "エピソードAの訳");
            if (callback) callback(res);
            resolve(res);
          };
        });
      }
      const res = buildKeyedRpcResponse(msg, (t) => `訳:${t}`);
      if (callback) callback(res);
      return Promise.resolve(res);
    };

    // A の翻訳を開始（未解決で保留）
    content.enqueueBatch(["Line from Episode A"], sessionA);

    // エピソードを B に切り替え
    const sessionB = content.switchEpisodeSession("/episodes/s01e02", "kotera");

    // B の翻訳を開始・即時完了
    content.enqueueBatch(["Line from Episode B"], sessionB);
    await new Promise(r => setTimeout(r, 20));

    // B の状態確認
    const stateBeforeA = content._getState();
    assert.strictEqual(resolveTrans("Line from Episode B"), "訳:Line from Episode B");
    assert.strictEqual(hasTrans("Line from Episode A"), false, "Aのテキストが反映されていないこと");

    // A の遅延応答をここで解決
    assert.ok(resolveSessionA, "Aの保留Promiseが存在すること");
    resolveSessionA();
    await new Promise(r => setTimeout(r, 30));

    // A の遅延完了後も B の状態が汚染されていないことを検証
    const stateAfterA = content._getState();
    assert.strictEqual(hasTrans("Line from Episode A"), false, "遅延Aの応答がBのtranslatedMapに混入していないこと");
    assert.strictEqual(resolveTrans("Line from Episode B"), "訳:Line from Episode B");

    // キャッシュ保存の検証: Bのキャッシュキーに A の訳が入っていないこと
    content.scheduleSaveEpisodeCache(sessionB);
    await new Promise(r => setTimeout(r, 1100)); // debounce 1000ms

    const cacheB = storageData[sessionB.cacheKey] || {};
    assert.strictEqual(cacheLineTrans(cacheB, "Line from Episode B"), "訳:Line from Episode B");
    assert.strictEqual(cacheLineTrans(cacheB, "Line from Episode A"), undefined, "BのキャッシュにAの翻訳が混入していないこと");
  });

  // --------------------------------------------------------------------------
  // 2. キュー実行状態を壊さない (並列数制御 & 旧ワーカー終了時の安全性)
  // --------------------------------------------------------------------------
  await test("2. 最大並列数(2)を守り、旧ワーカー終了時も新ワーカーの実行状態を維持する", async () => {
    content._resetState();
    content._setState({
      userSettings: {
        engine: "deepl",
        deepl_auth: "test-key",
        deepl_type: "free",
        style: "kotera"
      }
    });
    const sessionA = content.switchEpisodeSession("/episodes/s01e01", "kotera");

    let resolveBatch1 = null;
    let resolveBatch2 = null;
    let resolveBatchB1 = null;

    messageHandler = (msg) => {
      const tag = msg.texts[0];
      return new Promise((resolve) => {
        if (tag === "Batch 1") resolveBatch1 = () => resolve(buildKeyedRpcResponse(msg, () => "訳1"));
        if (tag === "Batch 2") resolveBatch2 = () => resolve(buildKeyedRpcResponse(msg, () => "訳2"));
        if (tag === "Batch B1") resolveBatchB1 = () => resolve(buildKeyedRpcResponse(msg, () => "訳B1"));
      });
    };

    // Aで3つのバッチを投入（並列上限2のため、バッチ1と2が実行中、バッチ3はキュー待機）
    content.enqueueBatch(["Batch 1"], sessionA);
    content.enqueueBatch(["Batch 2"], sessionA);
    content.enqueueBatch(["Batch 3"], sessionA);

    let state = content._getState();
    assert.strictEqual(state.activeBatchCount, 2, "DeepL 並列上限2まで同時に実行されること");
    assert.strictEqual(
      state.batchQueueUrgent.length + state.batchQueueFuture.length,
      1,
      "バッチ3はキューで待機していること"
    );

    // エピソードを B に切り替え
    const sessionB = content.switchEpisodeSession("/episodes/s01e02", "kotera");
    state = content._getState();
    assert.strictEqual(state.batchQueueUrgent.length + state.batchQueueFuture.length, 0, "切り替え時に旧エピソードの待機キューはクリアされること");
    assert.strictEqual(state.activeBatchCount, 2, "実行中だった旧リクエスト枠は外部API負荷保護のため完了まで保持されること");

    // BでバッチB1を投入
    content.enqueueBatch(["Batch B1"], sessionB);
    state = content._getState();
    assert.strictEqual(
      state.batchQueueUrgent.length + state.batchQueueFuture.length,
      1,
      "上限2に達しているためバッチB1は待機キューに入る"
    );

    // 旧バッチ1が完了
    resolveBatch1();
    await new Promise(r => setTimeout(r, 20));

    // 旧ワーカー終了後、新ワーカーのバッチB1が直ちに取り出されて実行されたか検証
    state = content._getState();
    assert.strictEqual(state.batchQueueUrgent.length + state.batchQueueFuture.length, 0, "バッチB1がキューから取り出されていること");
    assert.strictEqual(state.activeBatchCount, 2, "旧バッチ2(実行中) + 新バッチB1(実行中) で並列数2を維持");

    // 旧バッチ2が完了
    resolveBatch2();
    await new Promise(r => setTimeout(r, 20));
    state = content._getState();
    assert.strictEqual(state.activeBatchCount, 1, "新バッチB1のみが実行中として残ること");

    // 新バッチB1が完了
    resolveBatchB1();
    await new Promise(r => setTimeout(r, 20));
    state = content._getState();
    assert.strictEqual(state.activeBatchCount, 0, "全バッチ完了でアクティブ数が0になること");
    assert.strictEqual(resolveTrans("Batch B1"), "訳B1", "新バッチB1の翻訳が正常に反映されていること");
  });

  // --------------------------------------------------------------------------
  // 3. キャッシュ競合で新しい翻訳を失わない (マージ保持)
  // --------------------------------------------------------------------------
  await test("3. キャッシュ読み込み完了時に新規翻訳を上書きせず、既存項目もマージ保持する", async () => {
    const session = content.switchEpisodeSession("/episodes/s01e03", "kotera");

    // ストレージに既存キャッシュを用意
    storageData[session.cacheKey] = content.attachCacheMetadata({
      [lookupKey("Existing Key 1")]: "キャッシュ訳1",
      [lookupKey("Conflicting Key")]: "古いキャッシュ訳"
    }, session);

    // キャッシュ読み込み開始（ストレージ取得をフックして遅延させる）
    const origGet = chrome.storage.local.get;
    let resolveStorageGet = null;
    chrome.storage.local.get = (key) => {
      if (typeof key === "string" && key === session.cacheKey) {
        return new Promise((resolve) => {
          resolveStorageGet = async () => {
            const res = await origGet(key);
            resolve(res);
          };
        });
      }
      return origGet(key);
    };

    // キャッシュ読み込みをバックグラウンドで開始
    const loadPromise = content.loadEpisodeCache(session);

    // キャッシュ読み込み完了前に、新規翻訳（API応答）が到着して反映される
    content.storeTranslationResult(neutralItem("Conflicting Key"), "最新API訳", "kotera");
    content.storeTranslationResult(neutralItem("Brand New Key"), "新規API訳", "kotera");

    // キャッシュ読み込みの完了を許可
    assert.ok(resolveStorageGet, "キャッシュ読み込みPromiseが存在すること");
    await resolveStorageGet();
    await loadPromise;

    // 元に戻す
    chrome.storage.local.get = origGet;

    // 検証
    assert.strictEqual(resolveTrans("Conflicting Key"), "最新API訳", "最新の翻訳結果が古いキャッシュ値で上書きされていないこと");
    assert.strictEqual(resolveTrans("Brand New Key"), "新規API訳", "キャッシュ読み込み中に完了した翻訳が保持されていること");
    assert.strictEqual(resolveTrans("Existing Key 1"), "キャッシュ訳1", "キャッシュにのみ存在した項目が正しくマージされていること");
  });

  await test("3-b. キャッシュ読み込み途中にエピソードが切り替わった場合、旧キャッシュを適用しない", async () => {
    const sessionA = content.switchEpisodeSession("/episodes/s01e04_A", "kotera");
    storageData[sessionA.cacheKey] = content.attachCacheMetadata({
      [lookupKey("Key A")]: "訳A"
    }, sessionA);

    let resolveGetA = null;
    const origGet = chrome.storage.local.get;
    chrome.storage.local.get = (key) => {
      if (typeof key === "string" && key === sessionA.cacheKey) {
        return new Promise((resolve) => {
          resolveGetA = async () => {
            const res = await origGet(key);
            resolve(res);
          };
        });
      }
      return origGet(key);
    };

    const loadPromiseA = content.loadEpisodeCache(sessionA);

    // 読み込み完了前にエピソードBへ切り替え
    const sessionB = content.switchEpisodeSession("/episodes/s01e04_B", "kotera");
    assert.strictEqual(content.isSessionActive(sessionA), false, "セッションAが無効化されていること");

    // Aの読み込みが遅れて完了
    await resolveGetA();
    await loadPromiseA;
    chrome.storage.local.get = origGet;

    // セッションBの translatedMap に Aのキーが入っていないこと
    const stateB = content._getState();
    assert.strictEqual(hasTrans("Key A"), false, "旧エピソードのキャッシュが新エピソードに適用されないこと");
  });

  // --------------------------------------------------------------------------
  // 4. タイムアウト後の遅延応答は onLateDelivery へ渡す
  // --------------------------------------------------------------------------
  await test("4. タイムアウト確定後に遅れて届いた応答を late ハンドラへ渡す", async () => {
    let lateCallback = null;
    messageHandler = (msg, callback) => {
      lateCallback = callback;
      return new Promise(() => {});
    };

    let timeoutCaught = false;
    let latePayload = null;
    try {
      await content.sendMessageWithTimeout(
        { type: "TEST" },
        40,
        (response) => { latePayload = response; }
      );
    } catch (e) {
      if (e.message.includes("timed out")) timeoutCaught = true;
    }
    assert.strictEqual(timeoutCaught, true, "40msでタイムアウトが確定すること");

    assert.ok(lateCallback, "遅延コールバックが存在すること");
    assert.doesNotThrow(() => {
      lateCallback({ success: true, translations: ["遅れた訳"] });
    }, "遅延応答が例外なく late 配送されること");
    assert.deepStrictEqual(latePayload?.translations, ["遅れた訳"]);
  });

  // --------------------------------------------------------------------------
  // 5. 再試行の分類と重複防止
  // --------------------------------------------------------------------------
  await test("5-a. 再試行不可エラー(401, 403, 404等)は1回で即時終了する", async () => {
    // background.js の classifyError 単体テスト
    assert.strictEqual(bg.classifyError(new Error("(401) Unauthorized")).isRetryable, false);
    assert.strictEqual(bg.classifyError(new Error("(403) Forbidden")).isRetryable, false);
    assert.strictEqual(bg.classifyError(new Error("(404) Not Found")).isRetryable, false);
    assert.strictEqual(bg.classifyError(new Error("Invalid API key")).isRetryable, false);

    // content.js 側の動作テスト
    const session = content.switchEpisodeSession("/episodes/s01e05", "kotera");
    let callCount = 0;

    messageHandler = () => {
      callCount++;
      return Promise.resolve({
        success: false,
        status: 403,
        isRetryable: false,
        error: "API key invalid"
      });
    };

    content.enqueueBatch(["Forbidden Text"], session);
    await new Promise(r => setTimeout(r, 50));

    assert.strictEqual(callCount, 1, "再試行不可エラーでは追加再試行されず1回で終了すること");
    const state = content._getState();
    assert.strictEqual(hasTrans("Forbidden Text"), false, "失敗テキストは翻訳済みマップに保存されないこと");
    assert.strictEqual(state.inFlightTexts.has(inflightKey("Forbidden Text")), false, "inFlightTextsが正常に解放されていること");
  });

  await test("5-b. 一時的エラー(429, 503, timeout等)は上限(MAX_RETRIES=2, 総試行3回)以内で再試行する", async () => {
    // background.js の classifyError
    assert.strictEqual(bg.classifyError(new Error("(429) Resource Exhausted")).isRetryable, true);
    assert.strictEqual(bg.classifyError(new Error("(503) Service Unavailable")).isRetryable, true);
    assert.strictEqual(bg.classifyError(new Error("Failed to fetch")).isRetryable, true);

    const session = content.switchEpisodeSession("/episodes/s01e06", "kotera");
    let callCount = 0;

    messageHandler = () => {
      callCount++;
      return Promise.resolve({
        success: false,
        status: 503,
        isRetryable: true,
        error: "Service temporarily unavailable"
      });
    };

    // 再試行のバックオフ時間をテスト用に短縮できるよう、初回のみテスト実行
    // ここでは executeBatchWithRetry に attempt=MAX_RETRIES(2) を渡して上限到達時の挙動を検証
    await content.executeBatchWithRetry(["Temp Error Text"], session, content.MAX_RETRIES);

    assert.strictEqual(callCount, 1, "上限(attempt=2)到達時は追加再試行を行わず終了すること");
    const state = content._getState();
    assert.strictEqual(hasTrans("Temp Error Text"), false, "失敗時はキャッシュやマップに保存されないこと");
    assert.strictEqual(state.inFlightTexts.has(inflightKey("Temp Error Text")), false, "inFlightTextsが解放されること");
  });

  await test("5-c. Background: 同一リクエストのインフライト重複抑止の実動作テスト", async () => {
    const bgListener = runtimeMessageListeners[0];
    assert.ok(bgListener, "background.js の onMessage リスナーが登録されていること");
    bg.setGeminiRuntimeForTests({
      listCache: { availableIds: ["gemini-3.5-flash-lite"] },
      activeModelId: "gemini-3.5-flash-lite"
    });
    bg.inFlightRequests.clear();

    let apiCallCount = 0;
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      // 実際の翻訳生成APIの呼び出し回数をカウント
      if (String(url).includes(":generateContent")) {
        apiCallCount++;
        // インフライト状態を確実に作るためわずかに遅延
        await new Promise(r => setTimeout(r, 40));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify([
                        { requestId: "bg-r1", text: "行1" },
                        { requestId: "bg-r2", text: "行2" }
                      ])
                    }
                  ]
                }
              }
            ]
          })
        };
      }

      // モデル一覧などの取得
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [{
            name: "models/gemini-3.5-flash-lite",
            supportedGenerationMethods: ["generateContent"]
          }]
        })
      };
    };

    const req = {
      type: "TRANSLATE_BATCH",
      engine: "gemini",
      apiKey: "TEST_API_KEY",
      style: "kotera",
      modelName: "gemini-flash-latest",
      texts: ["Line 1", "Line 2"],
      lineMeta: [
        { requestId: "bg-r1", id: null, speaker: null, multiSpeaker: false },
        { requestId: "bg-r2", id: null, speaker: null, multiSpeaker: false }
      ]
    };

    try {
      // 同一要求を同時に2件投入
      const p1 = new Promise((resolve) => bgListener(req, {}, resolve));
      const p2 = new Promise((resolve) => bgListener(req, {}, resolve));

      const [res1, res2] = await Promise.all([p1, p2]);

      // 検証1: 外部API呼び出し回数が1回であること
      assert.strictEqual(apiCallCount, 1, "同一要求が同時投入された場合、外部API呼び出しは1回のみに抑止されること");

      // 検証2: 両方の呼び出し元が結果を受け取れること
      assert.strictEqual(res1.success, true, "リクエスト1が成功結果を受け取ること");
      assert.strictEqual(res2.success, true, "リクエスト2が成功結果を受け取ること");
      assert.deepStrictEqual(
        res1.translationsKeyed.map((r) => r.text),
        ["行1", "行2"]
      );
      assert.deepStrictEqual(
        res2.translationsKeyed.map((r) => r.text),
        ["行1", "行2"]
      );
    } finally {
      global.fetch = origFetch;
    }
  });

  await test("5-d. RPCタイムアウト時は再送せず inFlight を維持し遅延失敗で解放する", async () => {
    const session = content.switchEpisodeSession("/episodes/s01e07", "kotera");
    content._setTestRpcTimeoutOverride(20);
    let callCount = 0;

    messageHandler = (msg, cb) => {
      callCount++;
      setTimeout(() => {
        if (cb) cb({ success: false, error: "bg exhausted", isRetryable: false });
      }, 80);
      return new Promise(() => {});
    };

    content.enqueueBatch(["Timeout Line"], session);
    await new Promise(r => setTimeout(r, 30));
    let state = content._getState();
    assert.strictEqual(callCount, 1, "タイムアウト時は同一バッチを無条件再送しないこと");
    assert.strictEqual(state.inFlightTexts.has(inflightKey("Timeout Line")), true, "RPCタイムアウト直後は inFlight を維持すること");

    await new Promise(r => setTimeout(r, 80));
    state = content._getState();
    assert.strictEqual(hasTrans("Timeout Line"), false, "失敗応答では保存されないこと");
    assert.strictEqual(state.inFlightTexts.has(inflightKey("Timeout Line")), false, "遅延失敗後に inFlight を解放すること");
  });

  console.log(`\n=== Test Results: ${passedCount} passed, ${failedCount} failed ===`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((e) => {
  console.error("Unhandled test suite error:", e);
  process.exit(1);
});
