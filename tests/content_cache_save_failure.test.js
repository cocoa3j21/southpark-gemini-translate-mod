/**
 * キャッシュ保存失敗（quota 含む）の診断追加を検証する。
 * 旧実装は console.warn のみで capture にも残らず、「受理したのに保存されていない」層を
 * 確定できなかった（storage.local は unlimitedStorage 無しだと 10 MiB 上限で満杯になり得る）。
 */
const assert = require("assert");

const SEP = "\x1e";
const store = {};
global.chrome = {
  runtime: {
    // isContextValid() は chrome.runtime.id を見るので、保存経路のテストには必須
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: async () => ({})
  },
  storage: {
    local: {
      get: async (key) => {
        if (key === null || key === undefined) return { ...store };
        if (typeof key === "string") return { [key]: store[key] };
        const out = {};
        for (const k of [].concat(key)) out[k] = store[k];
        return out;
      },
      set: async (obj) => Object.assign(store, obj),
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete store[k];
      },
      getBytesInUse: async () => JSON.stringify(store).length
    },
    onChanged: { addListener: () => {} }
  }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {} }),
  body: { appendChild: () => {} }
};
global.window = global;
global.location = { pathname: "/ep/savefail" };
global.getComputedStyle = () => ({ position: "relative" });
// diagOn() は sessionStorage["sp_diag"]="1" でも立つ（storage 読込を待たずに有効化）
global.sessionStorage = {
  getItem: (k) => (k === "sp_diag" ? "1" : null),
  setItem: () => {},
  removeItem: () => {}
};

const content = require("../content.js");
const bg = require("../background.js");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}
const flush = () => new Promise((r) => setTimeout(r, 20));

function mkPayload(n) {
  const lines = {};
  for (let i = 0; i < n; i++) lines["cue" + SEP + "s" + i + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0"] = { trans: "訳" + i };
  return { __format: "cue_v2", lines };
}
function fresh() {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  store.sp_diag = true;
}

(async () => {
  console.log("=== cache save failure diagnostics ===\n");

  await test("1. QuotaBytesQuotaExceededError は quotaExceeded=true", () => {
    fresh();
    const err = new Error("Object too large?");
    err.name = "QuotaBytesQuotaExceededError";
    content.noteCacheSaveFailure("sp_cache_r11_x_gemini_m_kotera_ctx0", mkPayload(3), err);
    const st = content._getState();
    assert.strictEqual(st.lastCacheSaveFailure.quotaExceeded, true, JSON.stringify(st.lastCacheSaveFailure));
    assert.strictEqual(st.lastCacheSaveFailure.lines, 3);
    assert.strictEqual(st.cacheSaveFailureCount, 1);
    assert.ok(st.lastCacheSaveFailure.bytes > 0, "bytes が無い");
  });

  await test("2. message に quota を含む場合も quotaExceeded=true", () => {
    fresh();
    content.noteCacheSaveFailure("sp_cache_k", mkPayload(2), new Error("Maximum number of items exceeded (quota)"));
    assert.strictEqual(content._getState().lastCacheSaveFailure.quotaExceeded, true);
  });

  await test("3. 通常の例外は quotaExceeded=false（誤認しない）", () => {
    fresh();
    content.noteCacheSaveFailure("sp_cache_k", mkPayload(1), new Error("Some other failure"));
    const row = content._getState().lastCacheSaveFailure;
    assert.strictEqual(row.quotaExceeded, false, JSON.stringify(row));
    assert.strictEqual(row.message, "Some other failure");
  });

  await test("4. 失敗を積むと count が増え、直近だけ残る", () => {
    fresh();
    content.noteCacheSaveFailure("k1", mkPayload(1), new Error("e1"));
    content.noteCacheSaveFailure("k2", mkPayload(1), new Error("e2"));
    const st = content._getState();
    assert.strictEqual(st.cacheSaveFailureCount, 2);
    assert.strictEqual(st.lastCacheSaveFailure.message, "e2");
  });

  await test("5. diag 有効時は cache-save-fail がログに残る（emitStage 付き）", async () => {
    fresh();
    content.noteCacheSaveFailure("sp_cache_r11_x_gemini_m_kotera_ctx0", mkPayload(4), new Error("quota full"));
    await flush();
    const logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
    const hit = logs.filter((e) => e.emitStage === "cache-save-fail");
    assert.strictEqual(hit.length, 1, "emitStage 付きで残っていない: " + JSON.stringify(logs.map((e) => e.emitStage)));
    assert.strictEqual(hit[0].quotaExceeded, true);
    assert.strictEqual(hit[0].lines, 4);
    assert.ok(hit[0].key.indexOf("sp_cache_r11") >= 0, "key が記録されていない");
  });

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 実測 2026-11-29: モデル切替で cacheKey だけ動いた窓で受理済み 613 行を無言破棄していた。
  // 修正後は「送信時の桶」へ書き、別動画・別設定だけが中止になる。
  function setupForSave() {
    fresh();
    const session = content.switchEpisodeSession("/ep/moved", "kotera");
    // 再生中は videoId が付いている（＝unknown ではなく実値）という前提にする
    session.videoId = "vid-before";
    content._setState({ currentSession: session, isCacheLoaded: true });
    content.storeTranslationResult(
      { cueId: "q1", text: "Hello there", speaker: null, multiSpeaker: false, start: 10, end: 12 },
      "こんにちは", "kotera"
    );
    content.storeTranslationResult(
      { cueId: "q2", text: "General", speaker: "Stan", multiSpeaker: false, start: 20, end: 22 },
      "将軍", "kotera"
    );
    return session;
  }

  await test("6. cacheKey / model だけの移動は旧桶へ保存する（613 行の非保存を救う）", async () => {
    const session = setupForSave();
    const k1 = session.cacheKey;
    const m1 = session.model;
    assert.ok(k1 && m1, "session.cacheKey / model が無い");
    content.scheduleSaveEpisodeCache(session);
    // デバウンス待ちの間に rebind を模擬（同一 path/engine/style/rev、model と桶キーだけ動く）
    const m2 = "gemini-3.5-flash-lite";
    session.model = m2;
    session.cacheKey = k1.replace(encodeURIComponent(m1), encodeURIComponent(m2));
    await wait(1250);

    const written = store[k1];
    assert.ok(written, "送信時の桶に保存されていない（旧バグで 613 行消失と同じ経路）: keys=" + Object.keys(store).join(","));
    assert.strictEqual(written.__format, "cue_v2");
    assert.strictEqual(written.__model, m1, "桶キーと payload のモデルが食い違う（key/payload 不一致）");
    const lines = Object.keys(written.lines || {});
    assert.ok(lines.some((k) => k.split(SEP)[1] === "q1"), "q1 の訳が消えている: " + lines.length);
    assert.ok(lines.some((k) => k.split(SEP)[1] === "q2"), "q2 の訳が消えている");
    // 送信後の新桶には書かない（＝重複桶を増やさない）
    assert.strictEqual(store[session.cacheKey], undefined, " live 桶にも wrote している");

    const logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
    const rec = logs.filter((e) => e.emitStage === "cache-save-recovered");
    assert.ok(rec.length >= 1, "cache-save-recovered が出ていない: " + JSON.stringify(logs.map((e) => e.emitStage)));
    assert.strictEqual(rec[0].saveModel, m1);
    assert.strictEqual(rec[0].liveModel, m2);
    assert.ok(rec[0].entries >= 1, "entries が無い");
    const skipped = logs.filter((e) => e.emitStage === "cache-save-skipped-stale-session");
    assert.strictEqual(skipped.length, 0, "中止が出ている（救済されていない）: " + JSON.stringify(skipped));
  });

  await test("7. 別動画・別設定（path / videoId 違い）は従来どおり保存しない", async () => {
    // path 違い
    const s1 = setupForSave();
    const k1 = s1.cacheKey;
    content.scheduleSaveEpisodeCache(s1);
    s1.path = "/ep/other";
    await wait(1250);
    assert.strictEqual(store[k1], undefined, "別 episode の桶に書いた（交差混入）");
    let logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
    let skip = logs.filter((e) => e.emitStage === "cache-save-skipped-stale-session");
    assert.strictEqual(skip.length, 1, "path_changed が記録されていない: " + JSON.stringify(logs.map((e) => e.emitStage)));
    assert.strictEqual(skip[0].reason, "path_changed");

    // videoId 違い（同一 path で動画だけ差し替わったケース）
    const s2 = setupForSave();
    const k2 = s2.cacheKey;
    content.scheduleSaveEpisodeCache(s2);
    s2.videoId = "vid-after";
    await wait(1250);
    assert.strictEqual(store[k2], undefined, "別動画の訳を同一桶に混入した");
    logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
    skip = logs.filter((e) => e.emitStage === "cache-save-skipped-stale-session");
    assert.ok(skip.some((e) => e.reason === "video_changed"), "video_changed ではない: " + JSON.stringify(skip.map((e) => e.reason)));

    // videoId が unknown（送信中にまだ付いていない）だけなら**中止しない**＝起動直後の取りこぼし防止
    const s3 = setupForSave();
    const k3 = s3.cacheKey;
    s3.videoId = null;
    content.scheduleSaveEpisodeCache(s3);
    s3.videoId = "vid-later";
    await wait(1250);
    assert.ok(store[k3], "videoId が unknown だっただけで保存を中止した（過剰中止）");
    assert.ok(store[k3].__model, "videoId unknown 続行時にメタが欠落した");
    assert.ok(Object.keys(store[k3].lines || {}).length >= 1, "行が空で保存された");
  });

  await test("8. capture が保存失敗を notes に出し、整理手順へ誘導する", async () => {
    fresh();
    store.sp_gemini_runtime_v1 = {
      activeModelId: "gemini-flash-lite-latest",
      excludedUntil: {},
      unavailableModels: {},
      geminiHalt: { active: false },
      listCache: { at: 1, availableIds: ["gemini-flash-lite-latest"] }
    };
    store.sp_diag_logs_v1 = {
      logs: [
        {
          ts: Date.now() - 5000, stage: "cache-save-fail", emitStage: "cache-save-fail",
          key: "sp_cache_r11_x_gemini_m_kotera_ctx0", lines: 214, bytes: 91234,
          quotaExceeded: true, name: "QuotaBytesQuotaExceededError", message: "Object too large?"
        }
      ]
    };
    const r = await bg.spgtCaptureSubtitleGap();
    assert.strictEqual(r.cacheSaveFailures.length, 1);
    const hit = r.notes.filter((n) => String(n).indexOf("cache 保存失敗") >= 0);
    assert.strictEqual(hit.length, 1, JSON.stringify(r.notes));
    assert.ok(String(hit[0]).indexOf("QUOTA") >= 0, hit[0]);
    assert.ok(String(hit[0]).indexOf("214") >= 0, hit[0]);
    assert.ok(String(hit[0]).indexOf("spgtPruneStaleBuckets") >= 0, "整理手順へ誘導していない");
  });

  await test("9. storage 使用量と STORAGE 行が出る", async () => {
    fresh();
    store.sp_gemini_runtime_v1 = {
      activeModelId: "gemini-flash-lite-latest",
      excludedUntil: {},
      unavailableModels: {},
      geminiHalt: { active: false },
      listCache: { at: 1, availableIds: ["gemini-flash-lite-latest"] }
    };
    store.sp_diag_logs_v1 = { logs: [] };
    store["sp_cache_r11_" + encodeURIComponent("/ep/a") + "_gemini_gemini-flash-lite-latest_kotera_ctx0"] = {
      __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-flash-lite-latest",
      lines: mkPayload(5).lines
    };
    const r = await bg.spgtCaptureSubtitleGap();
    assert.strictEqual(typeof r.storageBytesInUse, "number", "getBytesInUse が反映されていない");
    assert.strictEqual(r.storageQuotaBytes, 10 * 1024 * 1024);
    assert.ok(r.reportText.indexOf("STORAGE") >= 0, "STORAGE 行が無い");
    assert.ok(r.notes.some((n) => String(n).indexOf("桶合計 1 個") >= 0), JSON.stringify(r.notes));
  });

  // 実測 2026-11-30: catch 節が try 内の `const key` / `let merged` を直接参照していたため
  // `ReferenceError: key is not defined` になり、保存失敗の報告（cache-save-fail）自体が落ちていた。
  // 修正後は keyForDiag / mergedForDiag を外側で参照するので、報告が残る。
  await test("10. 保存の catch で ReferenceError を出さず cache-save-fail が残る（key/merged のスコープ）", async () => {
    const session = setupForSave();
    const bucketKey = session.cacheKey;
    assert.ok(bucketKey, "session.cacheKey が無い");
    const origSet = chrome.storage.local.set;
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => { warns.push(a.map((x) => String(x)).join(" ")); };
    // 桶キーへの保存だけ失敗させる（診断ログの書き込みは通す＝emit を観測できるようにする）
    chrome.storage.local.set = async (obj) => {
      const keys = Object.keys(obj || {});
      if (keys.some((k) => k.indexOf("sp_cache_r") === 0)) {
        const err = new Error("Object too large?");
        err.name = "QuotaBytesQuotaExceededError";
        throw err;
      }
      return origSet(obj);
    };
    try {
      content.scheduleSaveEpisodeCache(session);
      await wait(1250);
    } finally {
      chrome.storage.local.set = origSet;
      console.warn = origWarn;
    }
    const logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
    const fail = logs.filter((e) => e.emitStage === "cache-save-fail");
    assert.strictEqual(
      fail.length, 1,
      "cache-save-fail が emit されていない（catch で落ちている疑い）: " + JSON.stringify(logs.map((e) => e.emitStage))
    );
    assert.strictEqual(fail[0].quotaExceeded, true, JSON.stringify(fail[0]));
    assert.ok(String(fail[0].key || "").indexOf("sp_cache_r11") >= 0, "key が報告されていない: " + JSON.stringify(fail[0]));
    assert.ok(fail[0].lines >= 1, "merged が報告されていない（lines）: " + JSON.stringify(fail[0]));
    assert.ok(fail[0].bytes > 0, "merged が報告されていない（bytes）: " + JSON.stringify(fail[0]));
    assert.ok(
      !warns.some((m) => m.indexOf("ReferenceError") >= 0 || m.indexOf("key is not defined") >= 0),
      "catch 内で ReferenceError が出ている: " + JSON.stringify(warns)
    );
    assert.strictEqual(content._getState().cacheSaveFailureCount, 1, "失敗カウントが増えていない");
    assert.strictEqual(store[bucketKey], undefined, "失敗したのに桶が書かれている");
  });

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
