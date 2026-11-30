/**
 * 2: 見終わった話の alias 自動整理（runAliasAutoGc）の回帰テスト。
 *
 * 安全装置の契約:
 *  - usedPct < 85% では発火しない
 *  - 再生中の話（location.pathname）は絶対に削除しない
 *  - 非再生話の alias を大きい順に削除し、80% 以下になったら止まる
 *  - 1 回あたり最大 3 話 / 2MB
 *  - 例外（storage.set throw）は外へ出さない（保存フローを壊さない）
 */
const assert = require("assert");

const QUOTA = 10 * 1024 * 1024;
let store = {};
let usageBase = 0;
let setThrows = false;

global.chrome = {
  runtime: {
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
        if (setThrows) throw new Error("quota exceeded (fake)");
        Object.assign(store, obj);
      },
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete store[k];
      },
      getBytesInUse: async () => usageBase + JSON.stringify(store).length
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
global.location = { pathname: "/episodes/now/south-park-now" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

function bucketKey(ep) {
  return `sp_cache_r11_%2Fepisodes%2F${ep}%2Fsouth-park-${ep}_gemini_gemini-3.5-flash-lite_kotera_ctx1`;
}

function aliasEntry(n) {
  return { t: "訳" + n, c: "777", s: null, m: false, a: "ctxph1:aaaaaaaaaa:bbbbbbbbbb:p" };
}

function normalEntry(n) {
  return { orig: "orig " + n, trans: "訳" + n, speaker: null, multiSpeaker: false, start: n, end: n, cueId: "777", contextFingerprint: "" };
}

/** ep ごとに aliases 件の alias と 1 件の通常行を持つ桶を作る */
function seed(epAliasCounts) {
  store = {};
  for (const [ep, count] of Object.entries(epAliasCounts)) {
    const lines = {};
    for (let i = 0; i < count; i++) lines[`aline${i}`] = aliasEntry(i);
    lines["normal0"] = normalEntry(0);
    store[bucketKey(ep)] = { __format: 2, lines };
  }
}

function setup(ratio) {
  content._resetState();
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: true,
    mask_kenny_mumble: false,
    prefetch_poll_enabled: false,
    cacheAliasAutoGc: true
  });
  usageBase = Math.max(0, Math.round(QUOTA * ratio) - JSON.stringify(store).length);
  setThrows = false;
}

function aliasCount(ep) {
  const b = store[bucketKey(ep)];
  if (!b) return 0;
  return Object.values(b.lines).filter((e) => content.isAliasCacheEntry(e)).length;
}

async function run() {
  return content.runAliasAutoGc();
}

console.log("=== alias auto GC ===\n");

test("1. usedPct 84% では発火しない", async () => {
  seed({ ep1: 5, ep2: 5 });
  setup(0.84);
  const res = await run();
  assert.strictEqual(res, null, "84% で発火した");
  assert.strictEqual(aliasCount("ep1"), 5, "ep1 が削られた");
  assert.strictEqual(aliasCount("ep2"), 5, "ep2 が削られた");
});

test("2. usedPct 86% でも再生中の話は削除しない", async () => {
  seed({ now: 20 });
  setup(0.86);
  const res = await run();
  assert.strictEqual(res, null, "対象が再生中の話だけなのに結果が返った");
  assert.strictEqual(aliasCount("now"), 20, "再生中の話の alias が削られた");
});

test("3. usedPct 86%: 非再生話の alias を大きい順に削除する", async () => {
  seed({ epBig: 30, epSmall: 5 });
  setup(0.86);
  const res = await run();
  assert.ok(res, "実行されなかった");
  assert.strictEqual(res.episodes, 2, "2 話とも対象になるはず: " + res.episodes);
  assert.strictEqual(aliasCount("epBig"), 0, "大きい話の alias が残っている");
  assert.strictEqual(aliasCount("epSmall"), 0, "小さい話の alias が残っている");
  assert.ok(res.removed >= 35, "削除件数が足りない: " + res.removed);
  assert.ok(res.afterPct <= res.beforePct, "before/after の関係が不正");
});

test("4. 1 回あたり最大 3 話で停止する", async () => {
  seed({ ep1: 3, ep2: 3, ep3: 3, ep4: 3 });
  setup(0.86);
  const res = await run();
  assert.ok(res, "実行されなかった");
  assert.strictEqual(res.episodes, 3, "上限 3 話を超えた: " + res.episodes);
  const remaining = ["ep1", "ep2", "ep3", "ep4"].reduce((n, ep) => n + aliasCount(ep), 0);
  assert.strictEqual(remaining, 3, "未処理の 1 話だけが残るはず: " + remaining);
});

test("5. storage.set が throw しても外へ例外を出さない", async () => {
  seed({ ep1: 10 });
  setup(0.86);
  setThrows = true;
  const res = await run();
  assert.strictEqual(res, null, "例外時に null を返していない");
  assert.strictEqual(aliasCount("ep1"), 10, "書き込み失敗時はストアが変わらないはず");
});

(async () => {
  for (const [name, fn] of cases) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (e) {
      console.error(`  [FAIL] ${name}`, e);
      process.exit(1);
    }
  }
  console.log(`\n${passed} tests passed.`);
})();