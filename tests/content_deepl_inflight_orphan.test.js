/**
 * DeepL / 共通: RPC タイムアウト後に応答が来ないとき inFlight 孤児を解放し先読み再開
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
      return Promise.resolve({ success: true, translationsKeyed: [] });
    }
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

global.document = {
  body: { appendChild: () => {} },
  getElementById: () => null,
  createElement: () => ({
    style: {},
    classList: { add: () => {}, remove: () => {} },
    appendChild: () => {}
  }),
  fullscreenElement: null,
  addEventListener: () => {},
  removeEventListener: () => {}
};

const content = require("../content.js");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildKeyedRpcResponse(msg, text) {
  const ids = (msg.lineMeta || []).map((r) => r.requestId);
  return {
    success: true,
    translationsKeyed: ids.map((id) => ({ id, text: text(msg.texts[0]) })),
    usedModel: msg.modelName,
    requestedModel: msg.modelName
  };
}

function deeplSession() {
  content._setState({
    userSettings: {
      engine: "deepl",
      deepl_type: "free",
      deepl_auth: "key",
      style: "simple",
      show_notifications: false
    },
    isCacheLoaded: true
  });
  const session = content.createEpisodeSession("/ep/deepl-orphan", "simple");
  content._setState({ currentSession: session, currentPath: session.path });
  return session;
}

function line(text) {
  return { text, cueId: `c-${text}`, speaker: null, multiSpeaker: false, start: 0, end: 2 };
}

(async () => {
  let passed = 0;
  async function test(name, fn) {
    content._resetState();
    messageHandler = null;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (e) {
      console.error(`  [FAIL] ${name}`, e);
      process.exit(1);
    }
  }

  console.log("=== DeepL inFlight orphan cleanup ===\n");

  await test("1. RPC 無応答タイムアウト後、孤児クリーンアップで inFlight 解放・後続バッチ可", async () => {
    const session = deeplSession();
    content._setTestRpcTimeoutOverride(20);
    content._setTestOrphanCleanupMs(40);
    messageHandler = () => new Promise(() => {});
    const stuck = line("Stuck line");
    content.enqueueBatch([stuck], session);
    await delay(25);
    assert.ok(content._getState().inFlightTexts.size > 0);
    await delay(50);
    assert.strictEqual(content._getState().inFlightTexts.size, 0);
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "復帰訳");
      if (cb) cb(res);
      return Promise.resolve(res);
    };
    const next = line("Next line");
    content.enqueueBatch([next], session);
    await delay(80);
    assert.strictEqual(content.resolveStoredTranslation(next, "simple"), "復帰訳");
  });

  await test("2. Gemini halt 中でも engine=deepl は execute を止めない", async () => {
    const session = deeplSession();
    content._setState({
      userSettings: {
        engine: "deepl",
        deepl_type: "free",
        deepl_auth: "key",
        gemini_halt_active: true,
        style: "simple"
      },
      currentSession: session,
      currentPath: session.path
    });
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "D");
      if (cb) cb(res);
      return Promise.resolve(res);
    };
    const item = line("DeepL with gemini halt flag");
    content.enqueueBatch([item], session);
    await delay(60);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), "D");
  });

  await test("3. 冷却期限後 isBatchCooldownActive が false になり先読み可能", async () => {
    const session = deeplSession();
    const item = line("Cooldown line");
    content.markBatchFailureCooldown([item], session, {
      quotaRetryAt: Date.now() + 80
    });
    assert.strictEqual(content.isBatchCooldownActive(item, "simple"), true);
    await delay(120);
    assert.strictEqual(content.isBatchCooldownActive(item, "simple"), false);
  });

  await test("5. 同一cueの新規要求中、旧cleanupは inFlight を解放しない", async () => {
    const session = deeplSession();
    content._setTestRpcTimeoutOverride(20);
    content._setTestOrphanCleanupMs(80);
    const item = line("Same cue");
    let rpcCount = 0;
    messageHandler = (msg, cb) => {
      rpcCount++;
      if (rpcCount === 1) return new Promise(() => {});
      setTimeout(() => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "二回目"));
      }, 100);
      return new Promise(() => {});
    };
    content.enqueueBatch([item], session);
    await delay(25);
    content.enqueueBatch([{ ...item }], session);
    await delay(30);
    assert.ok(content._getState().inFlightTexts.size > 0);
    await delay(60);
    assert.ok(content._getState().inFlightTexts.size > 0, "旧cleanup発火後も新規要求の inFlight を維持");
    await delay(60);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), "二回目");
  });

  await test("6. 遅延成功回収後の cleanup は無害（pending なしで no-op）", async () => {
    const session = deeplSession();
    content._setTestRpcTimeoutOverride(25);
    content._setTestOrphanCleanupMs(150);
    const item = line("Late ok");
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "遅延訳"));
      }, 50);
      return new Promise(() => {});
    };
    content.enqueueBatch([item], session);
    await delay(90);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), "遅延訳");
    const pendingBefore = content._getState().pendingBatchAccepts.size;
    assert.strictEqual(pendingBefore, 0);
    await delay(120);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), "遅延訳");
    assert.strictEqual(content._getState().inFlightTexts.size, 0);
  });

  await test("7. cleanup 後の旧応答は pending 欠落で受理されない", async () => {
    const session = deeplSession();
    content._setTestRpcTimeoutOverride(20);
    content._setTestOrphanCleanupMs(40);
    const item = line("Stale late");
    let lateCb = null;
    messageHandler = (msg, cb) => {
      lateCb = () => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "旧応答"));
      };
      return new Promise(() => {});
    };
    content.enqueueBatch([item], session);
    await delay(25);
    await delay(50);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), null);
    if (lateCb) lateCb();
    await delay(30);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), null);
  });

  await test("8. 旧セッションの cleanup は新セッションの inFlight に触れない", async () => {
    const sessionA = deeplSession();
    content._setTestRpcTimeoutOverride(20);
    content._setTestOrphanCleanupMs(60);
    const itemA = line("Old ep");
    messageHandler = () => new Promise(() => {});
    content.enqueueBatch([itemA], sessionA);
    await delay(25);
    const sessionB = content.switchEpisodeSession("/ep/deepl-new", "simple");
    content._setState({
      userSettings: { engine: "deepl", deepl_type: "free", deepl_auth: "key", style: "simple" },
      isCacheLoaded: true,
      currentSession: sessionB,
      currentPath: sessionB.path
    });
    messageHandler = (msg, cb) => {
      const res = buildKeyedRpcResponse(msg, () => "新エピソード");
      if (cb) cb(res);
      return Promise.resolve(res);
    };
    const itemB = line("New ep line");
    content.enqueueBatch([itemB], sessionB);
    await delay(80);
    assert.strictEqual(content.resolveStoredTranslation(itemB, "simple"), "新エピソード");
    await delay(40);
    assert.strictEqual(content.resolveStoredTranslation(itemB, "simple"), "新エピソード");
  });

  await test("4. 遅延成功は孤児処理前なら従来どおり受理", async () => {
    const session = deeplSession();
    content._setTestRpcTimeoutOverride(25);
    content._setTestOrphanCleanupMs(120);
    const item = line("Late ok");
    messageHandler = (msg, cb) => {
      setTimeout(() => {
        if (cb) cb(buildKeyedRpcResponse(msg, () => "遅延訳"));
      }, 50);
      return new Promise(() => {});
    };
    content.enqueueBatch([item], session);
    await delay(100);
    assert.strictEqual(content.resolveStoredTranslation(item, "simple"), "遅延訳");
    assert.strictEqual(content._getState().inFlightTexts.size, 0);
  });

  console.log(`\nResult: ${passed} passed`);
})();
