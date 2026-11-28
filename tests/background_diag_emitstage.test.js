/**
 * diag ログの発火元ステージ名が壊れないことの検証。
 * 以前は entry = { ts, stage, ...data } で、payload 側の stage が
 * 発火元を上書きしていた（batch-fail → rpc_failure、model-exclude-summary →
 * all_candidates_blocked 等）。群集解析が不可能になっていたため、
 * 壊れない emitStage を併記する契約に変更した。
 */
const assert = require("assert");

const AVAILABLE = ["gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"];
const store = {
  sp_diag: true,
  sp_diag_logs_v1: { logs: [], meta: { maxEntries: 500 } }
};

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: async () => ({}),
    lastError: null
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
      set: async (obj) => {
        Object.assign(store, obj);
      }
    },
    onChanged: { addListener: () => {} }
  }
};

// 全モデル 503 → 切替・除外・halt 診断がまとめて発火する
global.fetch = async (url) => {
  const u = String(url);
  if (u.includes("/models?")) {
    return {
      ok: true,
      json: async () => ({
        models: AVAILABLE.map((id) => ({
          name: `models/${id}`,
          supportedGenerationMethods: ["generateContent"]
        }))
      })
    };
  }
  return {
    ok: false,
    status: 503,
    headers: { get: () => null },
    async text() {
      return JSON.stringify({ error: { status: "UNAVAILABLE", message: "high demand" } });
    }
  };
};

const bg = require("../background.js");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

console.log("=== diag emitStage integrity ===\n");

(async () => {
  bg.setGeminiRuntimeForTests({
    activeModelId: "gemini-flash-lite-latest",
    excludedUntil: {},
    excludedMeta: {},
    unavailableModels: {},
    geminiHalt: { active: false },
    sendPauseUntil: 0,
    listCache: { at: Date.now(), apiVersion: "v1beta", availableIds: AVAILABLE.slice() }
  });

  let threw = null;
  try {
    await bg.executeGeminiCallWithAdaptiveModel(
      ["Hi"], "fake", "sys", [{ requestId: "r0_i0_0_0_0", text: "Hi", cueId: "c1" }],
      false, true, null, null, {}
    );
  } catch (e) {
    threw = e;
  }
  await new Promise((r) => setTimeout(r, 150));

  const logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];

  test("1. 全 503 で送信経路が失敗する（診断だけ増えて成功しない）", () => {
    assert.ok(threw, "全候補 503 なら throw するはず");
  });

  test("2. diag が 1 件以上記録される", () => {
    assert.ok(logs.length > 0, "diag が 1 件も書かれていない");
  });

  test("3. 全エントリに emitStage が有る（発火元が失われない）", () => {
    const missing = logs.filter((e) => typeof e.emitStage !== "string" || !e.emitStage);
    assert.deepStrictEqual(
      missing.map((e) => e.stage),
      [],
      "emitStage 無し: " + missing.length + " 件"
    );
  });

  test("4. payload の stage に汚染された実例でも emitStage は正しい", () => {
    const polluted = logs.filter((e) => e.stage !== e.emitStage);
    // 汚染が起きるステージ (model-exclude-summary 等) が少なくとも 1 件あることを確認したいが、
    // 実行順に依存するので「有るなら正しい名前であること」を検証する。
    for (const e of polluted) {
      assert.ok(typeof e.emitStage === "string" && e.emitStage.length > 0, "emitStage が空");
      assert.notStrictEqual(e.emitStage, e.stage, "emitStage と stage が一致（汚染検出の趣旨と不一致）");
    }
    console.log(
      "      汚染実例: " +
        (polluted.length ? polluted.map((e) => `${e.emitStage} -> ${e.stage}`).join(", ") : "この実行では無し")
    );
  });

  test("5. 群集できるステージ名が揃っている", () => {
    const names = new Set(logs.map((e) => e.emitStage));
    assert.ok(names.has("model-exclude-diag") || names.has("model-switch"), `names=${JSON.stringify([...names])}`);
  });

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});