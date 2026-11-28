/**
 * urgent 小バッチ分裂の解消（排出時コalesce）の回帰テスト。
 *
 * 実測（2026-11-28 15:53）: cueCount が 1〜4 なのに queueUrgent が 12、minuteSendsUsed 4/5。
 * 1 ジョブ＝1 送信だったため、cuechange 毎の少量投入がそのまま小バッチになり、
 * 分辺り上限で詰まっていた。排出時に urgent 内で最大 20 行まで合流させる。
 */
const assert = require("assert");

const store = {};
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
      set: async (obj) => Object.assign(store, obj)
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
global.location = { pathname: "/ep/coalesce" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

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

function mkLine(n) {
  return {
    cueId: "cue-" + n,
    text: "Line " + n,
    start: 10 + n,
    end: 11 + n,
    speaker: null,
    multiSpeaker: false
  };
}

function fresh() {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: false,
    mask_kenny_mumble: false
  });
  content.switchEpisodeSession("/ep/coalesce", "kotera");
  return content._getState();
}

console.log("=== urgent batch coalesce ===\n");

test("0. 前提: MAX_LINES_PER_TRANSLATE_RPC は 20 のまま", () => {
  assert.strictEqual(content.MAX_LINES_PER_TRANSLATE_RPC, 20);
});

test("1. 複数の urgent ジョブが 1 バッチに合流する", () => {
  const st = fresh();
  st.batchQueueUrgent.push({ items: [mkLine(1)], session: st.currentSession });
  st.batchQueueUrgent.push({ items: [mkLine(2), mkLine(3)], session: st.currentSession });
  st.batchQueueUrgent.push({ items: [mkLine(4), mkLine(5)], session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.ok(job, "取り出しできない");
  assert.strictEqual(job.items.length, 5, "合流後の行数不正: " + job.items.length);
  assert.strictEqual(st.batchQueueUrgent.length, 0, "キューが残っている");
  assert.strictEqual(job.session, st.currentSession, "セッションが違う");
});

test("2. 上限 20 行を超えず、残余はキューに残る", () => {
  const st = fresh();
  const many = [];
  for (let i = 0; i < 25; i++) many.push(mkLine(i));
  st.batchQueueUrgent.push({ items: many, session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 20, "1 回目が 20 行でない: " + job.items.length);
  assert.strictEqual(st.batchQueueUrgent.length, 1, "残余ジョブが無い");
  assert.strictEqual(st.batchQueueUrgent[0].items.length, 5, "残余が 5 行でない");
  const second = content.collectNextBatchItems();
  assert.strictEqual(second.items.length, 5, "2 回目で残余を拾えない");
});

test("3. urgent がある限り future は混ぜない", () => {
  const st = fresh();
  st.batchQueueUrgent.push({ items: [mkLine(1)], session: st.currentSession });
  st.batchQueueFuture.push({ items: [mkLine(90), mkLine(91)], session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 1, "future を巻き込んだ: " + job.items.length);
  assert.strictEqual(st.batchQueueFuture.length, 1, "future を消費した");
});

test("4. urgent が空なら future を合流する", () => {
  const st = fresh();
  st.batchQueueFuture.push({ items: [mkLine(1)], session: st.currentSession });
  st.batchQueueFuture.push({ items: [mkLine(2)], session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 2, "future を合流していない");
});

test("5. halt 再評価プローブは単独で出す（合流しない）", () => {
  const st = fresh();
  st.batchQueueUrgent.push({ items: [mkLine(1)], session: st.currentSession, isHaltReevalProbe: true });
  st.batchQueueUrgent.push({ items: [mkLine(2), mkLine(3)], session: st.currentSession });
  const probe = content.collectNextBatchItems();
  assert.strictEqual(probe.isHaltReevalProbe, true, "プローブを単独排出していない");
  assert.strictEqual(probe.items.length, 1, "プローブに他行を混ぜた: " + probe.items.length);
});

test("6. 同一行の重複は 1 通に寄せる", () => {
  const st = fresh();
  const dup = mkLine(7);
  st.batchQueueUrgent.push({ items: [dup], session: st.currentSession });
  st.batchQueueUrgent.push({ items: [dup, mkLine(8)], session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 2, "重複を排除していない: " + job.items.length);
});

test("7. 別セッションのジョブは捨てて inFlight を解放する", () => {
  const st = fresh();
  const dead = { id: 999, style: "kotera", cancelled: true, cacheKey: "x", revision: st.currentSession.revision };
  const orphan = mkLine(42);
  const key = content.translationInflightKey(orphan, "kotera");
  st.inFlightTexts.add(key);
  st.batchQueueUrgent.push({ items: [orphan], session: dead });
  st.batchQueueUrgent.push({ items: [mkLine(43)], session: st.currentSession });
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 1, "生死混在: " + job.items.length);
  assert.strictEqual(job.items[0].cueId, "cue-43", "生セッションの行を拾っていない");
  assert.strictEqual(st.inFlightTexts.has(key), false, "死んだ行の inFlight が残留");
});
test("8. 合流ジョブ数が診断用に記録される（実機確認用）", () => {
  const st = fresh();
  for (let i = 1; i <= 4; i++) {
    st.batchQueueUrgent.push({ items: [mkLine(i)], session: st.currentSession });
  }
  const job = content.collectNextBatchItems();
  assert.strictEqual(job.items.length, 4);
  assert.strictEqual(content._getState().lastBatchCoalesceJobs, 4, "合流数が記録されていない");

  const st2 = fresh();
  st2.batchQueueUrgent.push({ items: [mkLine(1), mkLine(2)], session: st2.currentSession });
  content.collectNextBatchItems();
  assert.strictEqual(content._getState().lastBatchCoalesceJobs, 1, "1 ジョブなのに合流数が増えている");
});



console.log(`\n${passed} tests passed.`);
process.exit(0);