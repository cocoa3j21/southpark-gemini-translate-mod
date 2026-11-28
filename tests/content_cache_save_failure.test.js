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

  await test("6. capture が保存失敗を notes に出し、整理手順へ誘導する", async () => {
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

  await test("7. storage 使用量と STORAGE 行が出る", async () => {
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

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
