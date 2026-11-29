/**
 * render diag の間引き（RENDER_DIAG_MIN_INTERVAL_MS）を検証する。
 * 実測 2026-11-29: render が diag リング 1500 件の 97.5% を占有し、
 * cache-load / batch-accept / cache-token を数秒で追放していた（evictionRisk=high）。
 * 原則: **判定に効く変化は常に発火**、同一状態の続きだけ間引く（stuck 検出=3サンプルは維持）。
 */
const assert = require("assert");

const store = {};

function makeClassList() {
  const set = new Set();
  return { add: (c) => set.add(c), remove: (c) => set.delete(c), has: (c) => set.has(c) };
}
function mockContainer() {
  return {
    _html: "",
    style: {},
    classList: makeClassList(),
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; },
    setAttribute() {},
    removeAttribute() {}
  };
}
/** showStatusBadge 等は style / className を触るので汎用要素を返す */
function mockEl() {
  return {
    style: {},
    className: "",
    innerHTML: "",
    textContent: "",
    classList: makeClassList(),
    appendChild() {},
    setAttribute() {},
    removeAttribute() {}
  };
}
function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end };
}
function videoAt(t, cues) {
  return {
    currentTime: t,
    textTracks: [{ mode: "hidden", kind: "subtitles", cues, activeCues: null, get length() { return cues.length; } }],
    length: 1,
    classList: makeClassList()
  };
}

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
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
      remove: async (keys) => { for (const k of [].concat(keys)) delete store[k]; },
      getBytesInUse: async () => 0
    },
    onChanged: { addListener: () => {} }
  }
};
global.sessionStorage = {
  getItem: (k) => (k === "sp_diag" ? "1" : null),
  setItem: () => {},
  removeItem: () => {}
};
const baseDocument = {
  createElement: () => {
    const el = { innerHTML: "" };
    Object.defineProperty(el, "textContent", {
      set(v) { el.innerHTML = String(v); },
      get() { return el.innerHTML; }
    });
    return el;
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  fullscreenElement: null,
  body: { appendChild: () => {} },
  getElementById: () => mockEl()
};
global.document = { ...baseDocument };
global.window = global;
global.location = { pathname: "/ep/throttle" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
async function test(name, fn) {
  try {
    content._resetState();
    Object.keys(store).forEach((k) => delete store[k]);
    store.sp_diag = true;
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}
const flush = () => new Promise((r) => setTimeout(r, 40));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function renderEvents() {
  const logs = (store.sp_diag_logs_v1 && store.sp_diag_logs_v1.logs) || [];
  return logs.filter((e) => e.emitStage === "render");
}
function draw(video) {
  const container = mockContainer();
  global.document = {
    ...baseDocument,
    getElementById: (id) => (id === "sp-subtitle-container" ? container : mockEl())
  };
  content._setState({
    currentVideo: video,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(video);
}

console.log("=== render diag throttle ===\n");

(async () => {
  const c1 = cue("k1", "Hello there", 9, 12);

  await test("1. 同じ状態の続き（currentTime だけ進む）は 1 件に絞る", async () => {
    for (const t of [9.1, 9.2, 9.3, 9.4, 9.5]) {
      draw(videoAt(t, [c1]));
      await flush();
    }
    const evs = renderEvents();
    assert.strictEqual(evs.length, 1, "間引きされず " + evs.length + " 件飛いた");
    assert.deepStrictEqual(evs[0].shownCueIds, ["k1"]);
  });

  await test("2. cue の集合が変われば即発火（間引きで見逃さない）", async () => {
    const c2 = cue("k2", "General", 9.2, 12);
    draw(videoAt(9.1, [c1]));
    await flush();
    draw(videoAt(9.2, [c1, c2]));
    await flush();
    const evs = renderEvents();
    assert.strictEqual(evs.length, 2, "遷移を拾えていない: " + evs.length);
    assert.deepStrictEqual(evs[1].shownCueIds, ["k1", "k2"]);
  });

  await test("3. 同一状態でも 2.5 秒経てば heartbeat が出る（stuck 検出の 3 サンプルを確保）", async () => {
    draw(videoAt(9.1, [c1]));
    await flush();
    assert.strictEqual(renderEvents().length, 1);
    // 同一集合のまま実時間を 2.6 秒進める（SW 側は samples>=3 で stuck を確定する）
    await wait(2600);
    draw(videoAt(11.0, [c1]));
    await flush();
    const evs = renderEvents();
    assert.ok(evs.length >= 2, "heartbeat が出ず stuck 検出が弱まる: " + evs.length);
    assert.strictEqual(evs[evs.length - 1].shownCueIds.join(","), "k1");
  });

  await test("4. 解決結果が変われば即発火（hit/miss の遷移）", async () => {
    draw(videoAt(9.1, [c1]));
    await flush();
    const before = renderEvents().length;
    // 同じ cue だが translation が入って translatedFlags / resolveOutcomes が変わる
    content.storeTranslationResult(
      { cueId: "k1", text: "Hello there", speaker: null, multiSpeaker: false, start: 9, end: 12 },
      "こんにちは", "kotera"
    );
    draw(videoAt(9.3, [c1]));
    await flush();
    const evs = renderEvents();
    assert.strictEqual(evs.length, before + 1, "hit 遷移を見逃した: " + evs.length);
    assert.ok(evs[evs.length - 1].translatedFlags.includes(true), " translatedFlags が更新されていない");
  });

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
