/**
 * 翻訳ルール世代付きキャッシュキーの本体検証。
 */

const assert = require("assert");

const storageData = {};
global.chrome = {
  runtime: {
    id: "test-extension-id",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: {
    local: {
      get: async (key) => {
        if (typeof key === "string") return { [key]: storageData[key] };
        return { ...storageData };
      },
      set: async (obj) => {
        Object.assign(storageData, obj);
      }
    },
    onChanged: { addListener: () => {} }
  }
};

const spCache = require("../translation_revision.js");
const content = require("../content.js");
const bg = require("../background.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    for (const k of Object.keys(storageData)) delete storageData[k];
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

async function testAsync(name, fn) {
  try {
    content._resetState();
    for (const k of Object.keys(storageData)) delete storageData[k];
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log("=== South Park AI Translate Mod - Cache Revision Test Suite ===\n");

test("1. 同じ世代・同条件ではキャッシュキーが安定し再利用できる", () => {
  const path = "/episodes/rev-test";
  const settings = {
    style: "kotera",
    engine: "gemini",
    gemini_model: "gemini-flash-latest"
  };
  const k1 = content.getEpisodeCacheKey(path, "kotera", settings);
  const k2 = content.getEpisodeCacheKey(path, "kotera", settings);
  assert.strictEqual(k1, k2);
  assert.ok(k1.includes(`r${content.TRANSLATION_REVISION}_`));
  content._setState({ userSettings: settings });
  const session = content.switchEpisodeSession(path, "kotera");
  assert.strictEqual(session.cacheKey, k1);
});

test("2. 世代が異なるペイロードは読み込まない", () => {
  const session = content.switchEpisodeSession("/episodes/old-rev", "kotera");
  const legacyPayload = { "Line": "旧訳" };
  assert.strictEqual(content.importEpisodeCachePayload(session, legacyPayload), 0);
  const wrongRev = content.attachCacheMetadata({ "Line": "旧訳" }, { ...session, revision: 1 });
  assert.strictEqual(content.importEpisodeCachePayload(session, wrongRev), 0);
});

test("4. エンジン・モデル・スタイルでキーが分かれる", () => {
  const path = "/episodes/multi";
  const base = { engine: "gemini", gemini_model: "gemini-flash-latest" };
  const kotera = content.getEpisodeCacheKey(path, "kotera", { ...base, style: "kotera" });
  const simple = content.getEpisodeCacheKey(path, "simple", { ...base, style: "simple" });
  const deepl = content.getEpisodeCacheKey(path, "simple", {
    engine: "deepl",
    deepl_type: "free",
    style: "simple"
  });
  const otherActiveModel = content.getEpisodeCacheKey(path, "kotera", {
    ...base,
    style: "kotera",
    gemini_active_model: "gemini-2.5-flash-lite"
  });
  assert.notStrictEqual(kotera, simple);
  assert.notStrictEqual(kotera, deepl);
  assert.notStrictEqual(kotera, otherActiveModel);
});

test("6. background 重複抑止キーに世代が含まれる", () => {
  const a = bg.getBatchDedupeKey({
    translationRevision: 2,
    engine: "gemini",
    modelName: "gemini-flash-latest",
    style: "kotera",
    texts: ["Hi"]
  });
  const b = bg.getBatchDedupeKey({
    translationRevision: 1,
    engine: "gemini",
    modelName: "gemini-flash-latest",
    style: "kotera",
    texts: ["Hi"]
  });
  assert.notStrictEqual(a, b);
  assert.ok(a.startsWith("r2:"));
});

test("7. 読み込みキー生成の単一ソース", () => {
  assert.strictEqual(
    spCache.TRANSLATION_REVISION,
    content.TRANSLATION_REVISION
  );
  assert.strictEqual(
    spCache.buildEpisodeCacheStorageKey("/x", "simple", "gemini", "m", 2),
    content.buildEpisodeCacheStorageKey("/x", "simple", "gemini", "m", 2)
  );
});

async function runAll() {
  await testAsync("3. 旧ストレージキーは通常経路で読まない", async () => {
    const path = "/episodes/legacy-key";
    const legacyKey = `sp_cache_${encodeURIComponent(path)}_kotera`;
    storageData[legacyKey] = { "Hello": "こんにちは" };
    assert.ok(content.isLegacyEpisodeCacheKey(legacyKey));
    const session = content.switchEpisodeSession(path, "kotera");
    assert.notStrictEqual(session.cacheKey, legacyKey);
    await content.loadEpisodeCache(session);
    assert.strictEqual(content._getState().translatedMap.has("Hello"), false);
    assert.ok(storageData[legacyKey], "旧キーのデータは削除しない");
  });

  await testAsync("5. 読み込みと保存が同じキー・メタデータを使う", async () => {
    const session = content.switchEpisodeSession("/episodes/save-load", "kotera");
    const alphaItem = { text: "Alpha", speaker: null, multiSpeaker: false };
    const alphaKey = content.buildTranslationLookupKey(alphaItem, "kotera");
    const payload = content.attachCacheMetadata({ [alphaKey]: "アルファ" }, session);
    storageData[session.cacheKey] = payload;
    await content.loadEpisodeCache(session);
    assert.strictEqual(content.resolveStoredTranslation(alphaItem, "kotera"), "アルファ");
    const betaItem = { text: "Beta", speaker: null, multiSpeaker: false };
    content.storeTranslationResult(betaItem, "ベータ", "kotera");
    content.scheduleSaveEpisodeCache(session);
    await new Promise((r) => setTimeout(r, 1100));
    const saved = storageData[session.cacheKey];
    const betaKey = content.buildTranslationLookupKey(betaItem, "kotera");
    assert.strictEqual(saved.__revision, content.TRANSLATION_REVISION);
    assert.strictEqual(saved.lines[alphaKey].trans, "アルファ");
    assert.strictEqual(saved.lines[betaKey].trans, "ベータ");
  });

  test("8. rev-6 内のプレーンキーは読み込まない", () => {
    const session = content.switchEpisodeSession("/episodes/plain-skip", "kotera");
    const payload = content.attachCacheMetadata({ "Plain only": "条件不明訳" }, session);
    assert.strictEqual(content.importEpisodeCachePayload(session, payload), 0);
    assert.strictEqual(
      content.resolveStoredTranslation(
        { text: "Plain only", speaker: null, multiSpeaker: false },
        "kotera"
      ),
      null
    );
  });

  await testAsync("10. rev-5 保存領域は rev-6 セッションで読まない", async () => {
    const path = "/episodes/rev5-bucket";
    const settings = { style: "kotera", engine: "gemini", gemini_model: "gemini-flash-latest" };
    content._setState({ userSettings: settings });
    const r5Key = spCache.buildEpisodeCacheStorageKey(path, "kotera", "gemini", "gemini-flash-latest", 5);
    const r6Key = content.getEpisodeCacheKey(path, "kotera", settings);
    const line = { text: "Do not mix", speaker: null, multiSpeaker: false };
  const composite = content.buildTranslationLookupKey(line, "kotera");
    storageData[r5Key] = content.attachCacheMetadata(
      { [composite]: "rev5の訳" },
      { revision: 5, engine: "gemini", model: "gemini-flash-latest", style: "kotera", cacheKey: r5Key }
    );
    storageData[r6Key] = content.attachCacheMetadata({ [composite]: "rev6の訳" }, {
      revision: content.TRANSLATION_REVISION,
      engine: "gemini",
      model: "gemini-flash-latest",
      style: "kotera",
      cacheKey: r6Key,
      path
    });
    const session = content.switchEpisodeSession(path, "kotera");
    await content.loadEpisodeCache(session);
    assert.strictEqual(content.resolveStoredTranslation(line, "kotera"), "rev6の訳");
    assert.ok(storageData[r5Key][composite], "rev-5 領域は削除しない");
  });

  test("9. メモリ上のプレーンキーに話者あり要求は落ちない", () => {
    const text = "Shared text.";
    content._getState().translatedMap.set(text, "中立っぽい訳");
    assert.strictEqual(
      content.resolveStoredTranslation({ text, speaker: "Kyle", multiSpeaker: false }, "kotera"),
      null
    );
    assert.strictEqual(
      content.resolveStoredTranslation({ text, speaker: null, multiSpeaker: true }, "kotera"),
      null
    );
    assert.strictEqual(
      content.resolveStoredTranslation({ text, speaker: null, multiSpeaker: false }, "kotera"),
      null
    );
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runAll();
