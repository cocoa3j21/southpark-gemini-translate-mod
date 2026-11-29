/**
 * 字幕欠落キャプチャ（background.spgtCaptureSubtitleGap）の層判定検証。
 * SW で 1 回実行する道具なので、実機の前にロジックを固定する。
 * 層: A_送信履歴なし / B_送信したが失敗 / C_受理したが未保存 / D_保存済みで未描画
 */
const assert = require("assert");

const SEP = "\x1e";
const T0 = Date.now();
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
      remove: async (keys) => { for (const k of [].concat(keys)) delete store[k]; },
      // Chrome は常に提供するのでモックにも入れる（storage 内訳の分岐を実際に通すため）
      getBytesInUse: async () => JSON.stringify(store).length
    },
    onChanged: { addListener: () => {} }
  }
};

const bg = require("../background.js");
const capture = bg.spgtCaptureSubtitleGap;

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

console.log("=== subtitle-gap capture triage ===\n");

test("0. export が存在する", () => {
  assert.strictEqual(typeof capture, "function", "spgtCaptureSubtitleGap が export に無い");
});

const CACHE_KEY =
  "sp_cache_r11_" + encodeURIComponent("/ep/a") + "_gemini_" +
  encodeURIComponent("gemini-flash-lite-latest") + "_kotera_ctx0";

function baseRuntime(halt) {
  return {
    activeModelId: "gemini-flash-lite-latest",
    excludedUntil: {},
    excludedMeta: {},
    unavailableModels: {},
    geminiHalt: halt || { active: false },
    sendPauseUntil: 0,
    listCache: {
      at: T0 - 1000,
      apiVersion: "v1beta",
      availableIds: ["gemini-flash-lite-latest", "gemini-3.1-flash-lite", "gemini-3.1-flash"]
    }
  };
}

(async () => {
  // ---- ケース1: Q1 型（部分欠落・4層すべて出現） ----
  Object.assign(store, {
    sp_diag: true,
    sp_gemini_runtime_v1: baseRuntime(null),
    [CACHE_KEY]: {
      __format: "cue_v2",
      __revision: 11,
      __engine: "gemini",
      __model: "gemini-flash-lite-latest",
      lines: { ["cue" + SEP + "cueA" + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0"]: { trans: "訳A" } }
    },
    sp_diag_logs_v1: {
      meta: { maxEntries: 500 },
      logs: [
        { ts: T0 - 9000, stage: "batch-accept", emitStage: "batch-accept", cueIds: ["cueA", "cueB"], episode: "/ep/a" },
        { ts: T0 - 8000, stage: "rpc_failure", emitStage: "batch-fail", cueIds: ["cueZ"], geminiErrorKind: "models_cooling", status: 429 },
        { ts: T0 - 7000, stage: "batch-partial-accept", emitStage: "batch-partial-accept", acceptedCount: 1, missingCount: 1, missingCueIds: ["cueC"] },
        { ts: T0 - 6000, stage: "render", emitStage: "render", currentTime: 12.3, shownCueIds: ["cueA"], translatedFlags: [true], resolveOutcomes: ["hit"] },
        { ts: T0 - 4000, stage: "untranslated-report", emitStage: "untranslated-report", episode: "/ep/a", count: 5, items: ["cueA", "cueB", "cueC", "cueW", "cueZ"].map((c) => ({ cueId: c, currentTime: 10, reason: "x" })) },
        { ts: T0 - 3000, stage: "batch-accept", cueIds: ["cueLegacy"] }
      ]
    }
  });

  const r1 = await capture();

  test("1. emitStage で群集できる（payload の stage に汚染されない）", () => {
    assert.strictEqual(r1.stageCounts["batch-fail"], 1, "batch-fail の群集失敗");
    assert.ok(r1.notes.some((n) => String(n).indexOf("emitStage 無し") === 0), "旧ログ混入の警告なし");
  });

  test("2. cache の cueId を FIELD_SEP から抽出できる", () => {
    assert.strictEqual(r1.caches.length, 1, "cache 検出失敗");
    assert.deepStrictEqual(r1.caches[0].cueIdSample, ["cueA"], "cueId 抽出不正");
  });

  test("3. 4層を正しく分離する", () => {
    const by = Object.fromEntries(r1.triage.map((x) => [x.cueId, x.layer]));
    assert.strictEqual(by["cueA"], "D_保存済みで未描画", "cueA=" + by["cueA"]);
    assert.strictEqual(by["cueB"], "C_受理したが未保存", "cueB=" + by["cueB"]);
    assert.strictEqual(by["cueC"], "B_送信したが失敗", "cueC=" + by["cueC"]);
    assert.strictEqual(by["cueZ"], "B_送信したが失敗", "cueZ=" + by["cueZ"]);
    assert.strictEqual(by["cueW"], "A_送信履歴なし", "cueW=" + by["cueW"]);
  });

  test("4. listCache の非 Lite 混入を検出する（Lite-only 実機確認）", () => {
    assert.deepStrictEqual(r1.runtime.nonLiteInListCache, ["gemini-3.1-flash"]);
    assert.ok(r1.notes.some((n) => String(n).indexOf("非 Lite") >= 0), "非 Lite 警告なし");
  });

  test("5. 結果が sp_diag_capture_v1 に保存される", () => {
    assert.ok(store.sp_diag_capture_v1 && store.sp_diag_capture_v1.payload, "capture 未保存");
  });

  // ---- ケース2: Q2 型（report 空・途中から出ない） ----
  delete store.sp_diag_capture_v1;
  store.sp_gemini_runtime_v1 = baseRuntime({ active: true, reason: "no_eligible_model", detail: "all_allowlisted_blocked" });
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 1000, stage: "render-empty", emitStage: "render-empty", reason: "no_visible_html",
        currentTime: 88.4, builtCount: 0, visibleCount: 0, haltActive: true, isCacheLoaded: true,
        activeCues: [
          { cueId: "cueQ2", start: 88.4, stored: false },
          { cueId: "cueA", start: 88.9, stored: true }
        ]
      }
    ]
  };

  const r2 = await capture();

  test("6. Q2 型: report 空でも activeCues から cue を特定する", () => {
    assert.strictEqual(r2.untranslated, null, "report 空のはず");
    assert.strictEqual(r2.triageTargetSources.renderEmptyActive, 1, "activeCues を対象化できていない");
    assert.strictEqual(r2.triage.length, 1, "stored=true を除外できていない");
    assert.strictEqual(r2.triage[0].cueId, "cueQ2");
    assert.strictEqual(r2.triage[0].layer, "A_送信履歴なし", r2.triage[0].layer);
  });

  test("7. Q2 型: halt 状態がそのまま出力される", () => {
    assert.strictEqual(r2.runtime.halted, true);
    assert.strictEqual(r2.runtime.haltDetail, "all_allowlisted_blocked");
  });

  // ---- ケース3: 律速の切り分け（窓拡幅が無効であることを数値で示す） ----
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 20000, stage: "batch-send", emitStage: "batch-send", cueCount: 3,
        queueUrgent: 0, queueFuture: 0, activeBatches: 1, minuteSendsUsed: 2, minuteCap: 5,
        sendPauseRemainMs: 0, model: "gemini-3.5-flash-lite", timeoutMs: 55500
      },
      { ts: T0 - 500, stage: "batch-latency", emitStage: "batch-latency", elapsedMs: 49500, cueCount: 3, ok: true, timeoutMs: 55500 },
      { ts: T0 - 400, stage: "batch-accept", emitStage: "batch-accept", cueIds: ["cueA"], episode: "/ep/a" }
    ]
  };
  const r3 = await capture();

  test("8. throughput: 送信実測とレイテンシを出す", () => {
    assert.strictEqual(r3.throughput.sendEvents, 1, "batch-send を数えていない");
    assert.ok(r3.throughput.latencyMs && r3.throughput.latencyMs.p50 === 49500, "latency 不正");
    assert.strictEqual(r3.throughput.lastSends[0].model, "gemini-3.5-flash-lite");
  });

  test("9. throughput: キュー残積ゼロ＝窓拡幅は無効と告げる", () => {
    assert.ok(
      r3.notes.some((n) => String(n).indexOf("キュー残積ゼロ") === 0),
      "notes: " + JSON.stringify(r3.notes)
    );
  });

  test("10. throughput: 1件が遅い場合はバッチ増量を警告する", () => {
    assert.ok(
      r3.notes.some((n) => String(n).indexOf("バッチ行数を増やすと逆効果") >= 0),
      "notes: " + JSON.stringify(r3.notes)
    );
  });

  // ---- ケース4: 遅延の実測（lag と 永久未達 の区別） ----
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  const mkRender = (ts, flags) => ({
    ts, stage: "render", emitStage: "render", currentTime: ts / 1000,
    shownCueIds: ["cueL", "cueS"], translatedFlags: flags
  });
  store.sp_diag_logs_v1 = {
    logs: [
      mkRender(T0 - 8000, [false, false]),
      mkRender(T0 - 6000, [false, false]),
      mkRender(T0 - 4000, [false, false]),
      mkRender(T0 - 2000, [true, false])
    ]
  };
  const r4 = await capture();

  test("11. delay: cue ごとの遅延_ms を出す", () => {
    assert.strictEqual(r4.delay.trackedCues, 2, "cue 追跡数不正");
    assert.strictEqual(r4.delay.resolvedWithLag, 1, "解決済み cue 数不正");
    assert.strictEqual(r4.delay.lagMs.p50, 6000, "lag p50 不正: " + JSON.stringify(r4.delay.lagMs));
  });

  test("12. delay: 最後まで付かない cue は欠落として扱う", () => {
    assert.strictEqual(r4.delay.stuckCount, 1, "stuck 数不正");
    assert.strictEqual(r4.delay.stuckCues[0].cueId, "cueS");
    assert.strictEqual(r4.triageTargetSources.renderStuck, 1, "stuck が対象化されていない");
    const s = r4.triage.find((x) => x.cueId === "cueS");
    assert.ok(s, "cueS が triage に無い");
    assert.strictEqual(s.layer, "A_送信履歴なし", s.layer);
    assert.ok(r4.notes.some((n) => String(n).indexOf("最後まで付かない") >= 0), "notes: " + JSON.stringify(r4.notes));
  });

  test("13. headline: 1 行で律速が読める要約を出す", () => {
    assert.strictEqual(typeof r4.headline, "string", "headline が無い");
    assert.ok(r4.headline.indexOf("lagP50=6000ms") >= 0, r4.headline);
    assert.ok(r4.headline.indexOf("stuck=1") >= 0, r4.headline);
    assert.ok(r4.headline.indexOf("models=") >= 0, r4.headline);
  });

  // ---- ケース5: 測定アーティファクトの回帰（サンプル打ち切り・誤フラグ） ----
  const manyLines = {};
  for (let i = 0; i < 70; i++) {
    manyLines["cue" + SEP + "c" + i + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"] = { trans: "訳" + i };
  }
  store[CACHE_KEY] = {
    __format: "cue_v2",
    __revision: 11,
    __engine: "gemini",
    __model: "gemini-flash-lite-latest",
    lines: manyLines
  };
  store.sp_diag_logs_v1 = {
    logs: [
      // translatedFlags=false でも resolveOutcomes=hit なら「訳あり」として扱う
      { ts: T0 - 3000, stage: "render", emitStage: "render", currentTime: 5, shownCueIds: ["c69", "cueHit"], translatedFlags: [false, false], resolveOutcomes: ["miss", "hit"] },
      { ts: T0 - 2000, stage: "render", emitStage: "render", currentTime: 6, shownCueIds: ["c69", "cueHit"], translatedFlags: [false, false], resolveOutcomes: ["miss", "hit"] },
      { ts: T0 - 1000, stage: "render", emitStage: "render", currentTime: 7, shownCueIds: ["c69", "cueHit"], translatedFlags: [false, false], resolveOutcomes: ["miss", "hit"] }
    ]
  };
  const r5 = await capture();

  test("14. inCache は全件集合で判定する（60件打ち切りの偽Cを出さない）", () => {
    assert.strictEqual(r5.cacheTotalCueIds, 70, "全件数がでていない: " + r5.cacheTotalCueIds);
    assert.ok(r5.caches[0].cueIdSample.length <= 60, "sample が打ち切りされていない");
    // c69 は sample(60件) の外。旧実装なら inCache=false → 偽の C 層になっていた
    const late = r5.triage.find((x) => x.cueId === "c69");
    assert.ok(late, "c69 が triage に無い");
    assert.strictEqual(late.inCache, true, "c69 が sample 外と誤認されている");
    assert.strictEqual(late.layer, "D_保存済みで未描画", late.layer);
  });

  test("15. delay は resolveOutcomes を使い、誤 stuck を出さない", () => {
    assert.strictEqual(r5.delay.metric, "resolveOutcomes", "計測.signal が不正");
    assert.strictEqual(r5.delay.stuckCount, 1, "stuck 過大計上: " + JSON.stringify(r5.delay.stuckCues));
    assert.strictEqual(r5.delay.stuckCues[0].cueId, "c69");
    assert.ok(!r5.triage.some((x) => x.cueId === "cueHit"), "hit の cue が欠落対象に入っている");
  });

  // ---- ケース6: 実稼働窓（活動が末尾に固まっている情形） ----
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: T0 - 1_800_000, stage: "render", emitStage: "render", currentTime: 1, shownCueIds: ["cueIdle"], translatedFlags: [true], resolveOutcomes: ["hit"] },
      { ts: T0 - 60000, stage: "batch-send", emitStage: "batch-send", cueCount: 20, queueUrgent: 0, queueFuture: 4, activeBatches: 1, minuteSendsUsed: 1, minuteCap: 5, sendPauseRemainMs: 0, model: "gemini-3.5-flash-lite", timeoutMs: 120000 },
      { ts: T0 - 30000, stage: "batch-send", emitStage: "batch-send", cueCount: 20, queueUrgent: 0, queueFuture: 3, activeBatches: 1, minuteSendsUsed: 2, minuteCap: 5, sendPauseRemainMs: 0, model: "gemini-3.5-flash-lite", timeoutMs: 120000 },
      { ts: T0 - 20000, stage: "batch-latency", emitStage: "batch-latency", elapsedMs: 9000, cueCount: 20, ok: true, timeoutMs: 120000 },
      { ts: T0 - 1000, stage: "batch-accept", emitStage: "batch-accept", cueIds: ["q1","q2","q3","q4","q5","q6","q7","q8","q9","q10","q11","q12","q13","q14","q15","q16","q17","q18","q19","q20"], episode: "/ep/a" }
    ]
  };
  const r6 = await capture();

  test("16. active 窓: 待機時間で薄まらない送信レートを出す", () => {
    assert.strictEqual(r6.throughput.sendEvents, 2, "send 数不正");
    assert.ok(r6.throughput.activeSpanSec >= 55 && r6.throughput.activeSpanSec <= 61, "activeSpanSec 不正: " + r6.throughput.activeSpanSec);
    assert.ok(r6.throughput.sendsPerActiveMin > r6.throughput.sendsPerMin, "active 基準が全窓より大きくない（薄まり問題が残っている）");
    assert.strictEqual(r6.throughput.maxCueCountPerSend, 20, "maxCueCountPerSend 不正");
  });

  test("17. active 窓: 行数計算が整合するなら誤警告を出さない", () => {
    const bad = r6.notes.some((n) => String(n).indexOf("行数計算が不整合") === 0);
    assert.ok(!bad, "2 send × 20 行 = 20 受理で不整合警告は誤り: " + JSON.stringify(r6.notes));
    assert.strictEqual(r6.throughput.lastSends.length, 2, "lastSends 数不正");
    assert.strictEqual(r6.throughput.lastSends[1].queueFuture, 3, "lastSends が古い順で並んでいる");
    assert.strictEqual(r6.throughput.lastSends[0].queueFuture, 4);
  });

  test("18. reportText: 1 回の出力で全部揃う", () => {
    assert.strictEqual(typeof r6.reportText, "string", "reportText が無い");
    // DIAG はログ窓の妥当性（content 無言停止の判別）用に追加したセクション（12 行に増えた）
    for (const key of ["HEADLINE", "NOTES", "DIAG", "DELAY", "SENDS", "RUNTIME", "BUCKETS", "STORAGE", "REBIND", "KEYDIFF", "LOAD", "TRIAGE"]) {
      assert.ok(r6.reportText.indexOf(key) >= 0, key + " が無い");
    }
    assert.ok(r6.reportText.indexOf("lagP50=") >= 0, "headline 本文が無い");
    assert.strictEqual(r6.reportText.split("\n").length, 12, "行数が想定と違う");
  });

  // ---- ケース7: rebind による別桶化（D 層の実原因候補） ----
  const otherKey =
    "sp_cache_r11_" + encodeURIComponent("/ep/b") + "_gemini_" +
    encodeURIComponent("gemini-flash-lite-latest") + "_kotera_ctx0";
  const activeKey =
    "sp_cache_r11_" + encodeURIComponent("/ep/b") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx0";
  delete store[CACHE_KEY];
  store[otherKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-flash-lite-latest",
    lines: { ["cue" + SEP + "orph" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"]: { trans: "訳" } }
  };
  store[activeKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-3.1-flash-lite",
    lines: { ["cue" + SEP + "here" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"]: { trans: "訳" } }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = "gemini-3.1-flash-lite";
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 4000, stage: "cache-rebind", emitStage: "cache-rebind",
        reason: "runtime_cache_token_change", prevModel: "gemini-flash-lite-latest",
        nextModel: "gemini-3.1-flash-lite", cueMapSizeBefore: 544, evacuatedToHold: 544,
        holdSizeBefore: 0, holdSizeAfterEvac: 544, holdCleared: true
      },
      [0, 1, 2].map((i) => ({
        ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
        shownCueIds: ["orph", "here"], translatedFlags: [true, true],
        resolveOutcomes: ["miss", "hit"]
      }))
    ].flat()
  };
  const r7 = await capture();

  test("19. 桶帰属: 訳が active 以外の桶にしか無いと特定する", () => {
    const orph = r7.triage.find((x) => x.cueId === "orph");
    assert.ok(orph, "orph が triage に無い");
    assert.strictEqual(orph.inCache, true, "inCache が不正");
    assert.deepStrictEqual(orph.cachedInModels, ["gemini-flash-lite-latest"], "cachedInModels 不正");
    assert.strictEqual(orph.inActiveBucket, false, "active 桶判定が不正");
    assert.strictEqual(orph.layer, "D_保存済みで未描画");
    assert.strictEqual(r7.bucketOrphans.length, 1, "bucketOrphans 不正: " + JSON.stringify(r7.bucketOrphans));
    assert.ok(r7.notes.some((n) => String(n).indexOf("rebind") >= 0), "notes: " + JSON.stringify(r7.notes));
  });

  test("20. 桶帰属: active 桶に有る cue は orphan 扱いしない", () => {
    assert.ok(!r7.triage.some((x) => x.cueId === "here"), "hit の here が対象化されている");
    assert.ok(r7.bucketOrphans.every((x) => x.cueId !== "here"), "here が orphan に入っている");
    assert.ok(r7.reportText.indexOf("BUCKETS") >= 0);
  });

  test("21. REBIND: モデル切替で退避した件数と hold 破棄が見える", () => {
    const line = r7.reportText.split("\n").find((l) => l.indexOf("REBIND") === 0) || "";
    assert.ok(line.indexOf("gemini-flash-lite-latest") >= 0, "prevModel が無い: " + line);
    assert.ok(line.indexOf("\"holdCleared\":true") >= 0, "holdCleared が無い: " + line);
    assert.ok(line.indexOf("544") >= 0, "退避件数が無い: " + line);
    assert.strictEqual(r7.cacheRebind.length, 1, "cache-rebind を拾えていない");
  });

  // ---- ケース8: 検索キーのフィールド差（訳が有るのに hit しない直接原因） ----
  const diffKey =
    "sp_cache_r11_" + encodeURIComponent("/ep/c") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  delete store[otherKey];
  delete store[activeKey];
  store[diffKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-3.1-flash-lite",
    // 保存側は 8 部品（ctxfp 無し）
    lines: { ["cue" + SEP + "kdiff" + SEP + "10.5" + SEP + "12.3" + SEP + "Stan" + SEP + "0"]: { trans: "訳" } }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = "gemini-3.1-flash-lite";
  store.sp_diag_logs_v1 = {
    logs: [0, 1, 2].map((i) => ({
      ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
      shownCueIds: ["kdiff"], translatedFlags: [false], resolveOutcomes: ["miss"],
      // 表示側は 10 部品（ctxfp が付く）＝キーが合わない
      keyParts: [["cue", "kdiff", "10.5", "12.3", "Stan", "0", "ctxfp", "fp1", "x", "y"]]
    }))
  };
  const r8 = await capture();

  test("22. keyDiff: 保存キーと検索キーのズレた field を特定する", () => {
    assert.strictEqual(r8.keyDiff.length, 1, "keyDiff が無い: " + JSON.stringify(r8.keyDiff));
    const d = r8.keyDiff[0];
    assert.strictEqual(d.cueId, "kdiff");
    assert.strictEqual(d.storedModel, "gemini-3.1-flash-lite");
    assert.ok(d.displayKey && d.storedKey, "キーが出ていない");
    assert.ok(d.diffCount >= 1, "diffCount 不正: " + d.diffCount);
    assert.strictEqual(d.diffIdx[0].i, 6, "最初のズレ位置が想定と違う: " + JSON.stringify(d.diffIdx));
    assert.strictEqual(d.diffIdx[0].stored, null);
    assert.ok(r8.notes.some((n) => String(n).indexOf("検索キー不一致") === 0), "notes: " + JSON.stringify(r8.notes));
    assert.ok(r8.reportText.indexOf("KEYDIFF   {") >= 0, "reportText に KEYDIFF 内容が無い");
  });

  // ---- ケース9: キーは完全一致なのに miss → 桶選択側の問題 ----
  const exactBucket =
    "sp_cache_r11_" + encodeURIComponent("/ep/d") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_simple_ctx0";
  delete store[diffKey];
  store[exactBucket] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-3.1-flash-lite",
    lines: { ["cue" + SEP + "kexact" + SEP + "10.5" + SEP + "12.3" + SEP + "Stan" + SEP + "0"]: { trans: "訳" } }
  };
  store.sp_diag_logs_v1 = {
    logs: [0, 1, 2].map((i) => ({
      ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
      shownCueIds: ["kexact"], translatedFlags: [false], resolveOutcomes: ["miss"],
      keyParts: [["cue", "kexact", "10.5", "12.3", "Stan", "0"]]
    }))
  };
  const r9 = await capture();

  test("23. keyDiff: 完全一致ならキー差ゼロとして扱う", () => {
    assert.strictEqual(r9.keyDiff.length, 1, "keyDiff が無い");
    const d = r9.keyDiff[0];
    assert.strictEqual(d.cueId, "kexact");
    assert.strictEqual(d.matchesAnyStored, true, "matchesAnyStored が不正");
    assert.strictEqual(d.diffCount, 0, "diffCount 不正: " + JSON.stringify(d.diffIdx));
  });

  test("24. keyDiff: 完全一致なのに miss なら桶選択側の問題として告知する", () => {
    assert.ok(
      r9.notes.some((n) => String(n).indexOf("バケット選択側の問題") >= 0),
      "notes: " + JSON.stringify(r9.notes)
    );
    assert.ok(!r9.notes.some((n) => String(n).indexOf("検索キー不一致") === 0), "誤ってキー不一致警告が出た");
  });

  // ---- ケース10: halt で active=null でも live 桶（cache-token）で判定する ----
  Object.keys(store).forEach((k) => {
    if (k.indexOf("sp_cache_r") === 0) delete store[k];
  });
  const ghostBucket =
    "sp_cache_r11_" + encodeURIComponent("/ep/e") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite-preview") + "_kotera_ctx1";
  store[ghostBucket] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-3.1-flash-lite-preview",
    lines: { ["cue" + SEP + "ghost" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"]: { trans: "訳" } }
  };
  store.sp_gemini_runtime_v1 = baseRuntime({ active: true, reason: "no_eligible_model", detail: "eligible_empty" });
  store.sp_gemini_runtime_v1.activeModelId = null;
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: T0 - 9000, stage: "cache-token", emitStage: "cache-token", cacheToken: "gemini-flash-lite-latest", activeModelId: null, sessionCacheModel: "gemini-flash-lite-latest", rebind: false, skipRebindReason: "halt" },
      { ts: T0 - 8000, stage: "cache-load", emitStage: "cache-load", loadedCount: 0, cueMapSizeAfter: 0, holdSizeAfter: 0, loadFollowedRebind: false, loadDurationMs: 12 },
      { ts: T0 - 3000, stage: "render", emitStage: "render", currentTime: 5, shownCueIds: ["ghost"], translatedFlags: [false], resolveOutcomes: ["miss"], keyParts: [["cue", "ghost", "1", "2", "", "0"]] },
      { ts: T0 - 2000, stage: "render", emitStage: "render", currentTime: 6, shownCueIds: ["ghost"], translatedFlags: [false], resolveOutcomes: ["miss"], keyParts: [["cue", "ghost", "1", "2", "", "0"]] },
      { ts: T0 - 1000, stage: "render", emitStage: "render", currentTime: 7, shownCueIds: ["ghost"], translatedFlags: [false], resolveOutcomes: ["miss"], keyParts: [["cue", "ghost", "1", "2", "", "0"]] }
    ]
  };
  const r10 = await capture();

  test("25. live 桶: active=null でも cache-token で桶の実在を判定する", () => {
    assert.strictEqual(r10.runtime.activeModelId, null, "前提が崩れた");
    assert.strictEqual(r10.liveBucket.cacheToken, "gemini-flash-lite-latest", "cacheToken未取得");
    assert.strictEqual(r10.liveBucket.bucketExists, false, "存在しない桶を実在と誤認");
    assert.ok(r10.notes.some((n) => String(n).indexOf("live 桶") >= 0), "notes: " + JSON.stringify(r10.notes));
  });

  test("26. orphan: active が null でも D 層を orphan として拾う", () => {
    assert.strictEqual(r10.bucketOrphans.length, 1, "orphan が 0 に化けている: " + JSON.stringify(r10.bucketOrphans));
    assert.strictEqual(r10.bucketOrphans[0].cueId, "ghost");
    assert.ok(r10.cacheLoads.length === 1 && r10.cacheLoads[0].loadedCount === 0, "cache-load がでていない");
    assert.ok(r10.reportText.indexOf("LOAD   ") >= 0, "LOAD 行が無い");
  });

  // ---- ケース11: ctxfp のズレだけ（実機で観測した真犯人） ----
  const driftModel = "gemini-3.1-flash-lite";
  const driftBucket =
    "sp_cache_r11_" + encodeURIComponent("/ep/f") + "_gemini_" +
    encodeURIComponent(driftModel) + "_kotera_ctx1";
  Object.keys(store).forEach((k) => { if (k.indexOf("sp_cache_r") === 0) delete store[k]; });
  store.sp_diag_capture_v1 && delete store.sp_diag_capture_v1;
  store[driftBucket] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: driftModel,
    lines: {
      ["cue" + SEP + "drift" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0" + SEP + "ctxfp" + SEP + "ctxp1:drift:A:prior"]: { trans: "訳A" }
    }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = driftModel;
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: T0 - 9000, stage: "cache-token", emitStage: "cache-token", cacheToken: driftModel, activeModelId: driftModel, sessionCacheModel: driftModel, rebind: false },
      ...[0, 1, 2].map((i) => ({
        ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
        shownCueIds: ["drift"], translatedFlags: [false], resolveOutcomes: ["miss"],
        // 指紋の隣接 cue が A→B にズレている（他は同一）
        keyParts: [["cue", "drift", "1", "2", "", "0", "ctxfp", "ctxp1:drift:B:prior"]]
      }))
    ]
  };
  const r11 = await capture();

  test("27. keyDiffSummary: ctxfp だけのズレを数える", () => {
    assert.strictEqual(r11.keyDiffSummary.ctxfpOnly, 1, JSON.stringify(r11.keyDiffSummary));
    assert.strictEqual(r11.keyDiffSummary.baseFieldDiff, 0, "基本フィールド差と誤認された");
    assert.strictEqual(r11.keyDiffSummary.exactMatch, 0, "完全一致と誤認された");
    assert.ok(r11.notes.some((n) => String(n).indexOf("文脈指紋(ctxfp)のズレだけ") === 0), JSON.stringify(r11.notes));
  });

  test("28. ctxfp ズレは桶の問題として誤って分類しない", () => {
    const row = r11.triage.find((x) => x.cueId === "drift");
    assert.ok(row, "drift が triage に無い");
    assert.strictEqual(row.inCache, true, "cueId 単位の存在判定が失敗");
    assert.strictEqual(row.inActiveBucket, true, "active 桶判定が失敗");
    assert.strictEqual(row.layer, "D_保存済みで未描画", row.layer);
    assert.strictEqual(r11.bucketOrphans.length, 0, "桶 orphan と誤検出した");
    assert.strictEqual(r11.liveBucket.bucketExists, true, "live 桶を実在でないと誤認");
  });

  // ---- ケース12: 実測パターン（窓スライド）を先に走らせてから同期アサート ----
  const T29 = "244101702541370108484037689809";
  const storedFp29 = `ctxp1:${T29}:A:prior|B:prior|C:prior|D:prior|E:following`;
  const displayFp29 = `ctxp1:${T29}:B:prior|C:prior|D:prior|X:prior|E:following`;
  const slideBucket =
    "sp_cache_r11_" + encodeURIComponent("/ep/g") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  Object.keys(store).forEach((k) => { if (k.indexOf("sp_cache_r") === 0) delete store[k]; });
  store[slideBucket] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-3.1-flash-lite",
    lines: {
      ["cue" + SEP + T29 + SEP + "34.7" + SEP + "37.3" + SEP + "" + SEP + "0" + SEP + "ctxfp" + SEP + storedFp29]: { trans: "訳スライド" }
    }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = "gemini-3.1-flash-lite";
  const parts29 = (fp) => ["cue", T29, "34.7", "37.3", "", "0", "ctxfp", fp];
  store.sp_diag_logs_v1 = {
    logs: [0, 1, 2].map((i) => ({
      ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
      shownCueIds: [T29], translatedFlags: [false], resolveOutcomes: ["miss"],
      keyParts: [parts29(displayFp29)]
    }))
  };
  const r12 = await capture();

  test("29. 実測パターン: 窓がスライドして中身が入り替わるズレを数値化する", () => {
    const row = r12.keyDiff[0];
    assert.ok(row, "keyDiff が無い");
    assert.strictEqual(row.diffCount, 1, "diffCount 不正");
    assert.strictEqual(row.matchesAnyStored, false, "完全一致と誤認");
    assert.strictEqual(row.priorOverlap, 0.75, "重複率不正: " + row.priorOverlap);
    assert.strictEqual(row.priorOrderConflict, false, "順序矛盾なしを矛盾と誤認");
    assert.strictEqual(r12.keyDiffSummary.ctxfpOnly, 1);
    assert.strictEqual(r12.keyDiffSummary.shiftNotTruncation, 1, "スライド型を数えていない");
    assert.ok(r12.notes.some((n) => String(n).indexOf("スライド") >= 0), JSON.stringify(r12.notes));
  });

  // ---- ケース13: 誤検知の修正（timeout 比較）と live 桶の推定 ----
  test("30. timeout 差が大きい場合はレイテンシ警告を出さない（旧実装は常に誤検知）", () => {
    assert.ok(
      !r6.notes.some((n) => String(n).indexOf("バッチ行数を増やすと逆効果") >= 0),
      "9s / 120s で誤検知した: " + JSON.stringify(r6.notes)
    );
  });

  const hotBucket =
    "sp_cache_r11_" + encodeURIComponent("/ep/h") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx0";
  Object.keys(store).forEach((k) => { if (k.indexOf("sp_cache_r") === 0) delete store[k]; });
  store[hotBucket] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-3.1-flash-lite",
    lines: { ["cue" + SEP + "hot" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"]: { trans: "訳" } }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = null;
  store.sp_diag_logs_v1 = {
    logs: [
      // cache-token は無し。batch-send の model から推定する
      { ts: T0 - 30000, stage: "batch-send", emitStage: "batch-send", cueCount: 20, queueUrgent: 0, queueFuture: 0, activeBatches: 1, minuteSendsUsed: 1, minuteCap: 5, sendPauseRemainMs: 0, model: "gemini-3.1-flash-lite", timeoutMs: 120000 },
      { ts: T0 - 20000, stage: "batch-latency", emitStage: "batch-latency", elapsedMs: 118000, cueCount: 20, ok: true, timeoutMs: 120000 },
      ...[0, 1, 2].map((i) => ({
        ts: T0 - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 5 + i,
        shownCueIds: ["hot"], translatedFlags: [false], resolveOutcomes: ["miss"],
        keyParts: [["cue", "hot", "1", "2", "", "0"]]
      }))
    ]
  };
  const r13 = await capture();

  test("31. cache-token が無くても batch-send から live 桶を推定する", () => {
    assert.strictEqual(r13.liveBucket.cacheToken, "gemini-3.1-flash-lite", "推定できていない");
    assert.strictEqual(r13.liveBucket.tokenSource, "batch-send(推定)", "由来が出ていない");
    assert.strictEqual(r13.liveBucket.bucketExists, true, "実在桶を不在と誤認");
    assert.ok(r13.notes.some((n) => String(n).indexOf("batch-send のモデル") >= 0), JSON.stringify(r13.notes));
  });

  test("32. timeout に近いレイテンシだけを警告する", () => {
    const hit = r13.notes.filter((n) => String(n).indexOf("バッチ行数を増やすと逆効果") >= 0);
    assert.strictEqual(hit.length, 1, "警告件数不正: " + JSON.stringify(r13.notes));
    assert.ok(String(hit[0]).indexOf("118000ms") >= 0 && String(hit[0]).indexOf("120000ms") >= 0, hit[0]);
  });

  // ---- ケース14: 小バッチ分裂（送信組立てが律速）の実測相当 ----
  delete store.sp_diag_capture_v1;
  store.sp_diag = true;
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: T0 - 5000, stage: "batch-send", emitStage: "batch-send", cueCount: 4, coalescedJobs: 4, queueUrgent: 12, queueFuture: 0, activeBatches: 1, minuteSendsUsed: 4, minuteCap: 5, model: "gemini-3.1-flash-lite" },
      { ts: T0 - 4000, stage: "batch-send", emitStage: "batch-send", cueCount: 2, coalescedJobs: 2, queueUrgent: 10, queueFuture: 0, activeBatches: 1, minuteSendsUsed: 5, minuteCap: 5, model: "gemini-3.1-flash-lite" },
      { ts: T0 - 3000, stage: "batch-send", emitStage: "batch-send", cueCount: 1, coalescedJobs: 1, queueUrgent: 9, queueFuture: 0, activeBatches: 1, minuteSendsUsed: 2, minuteCap: 5, model: "gemini-3.1-flash-lite" },
      { ts: T0 - 2000, stage: "render", emitStage: "render", currentTime: 5, shownCueIds: ["hot"], translatedFlags: [true], resolveOutcomes: ["hit"] }
    ]
  };
  const r14 = await capture();

  test("33. 1送信あたり平均行数を出す（小バッチ分裂の実測指標）", () => {
    assert.strictEqual(r14.throughput.meanCueCountPerSend, 2.3, "mean=" + r14.throughput.meanCueCountPerSend);
    assert.strictEqual(r14.throughput.lastSends[0].coalescedJobs, 4, "合流ジョブ数が lastSends に出ていない");
  });

  test("34. 上限到達＋残積＋小行数のときだけ「送信組立て」を律速候補として出す", () => {
    const hit = r14.notes.filter((n) => String(n).indexOf("律速候補: 送信組立て") >= 0);
    assert.strictEqual(hit.length, 1, "件数不正: " + JSON.stringify(r14.notes));
    assert.ok(String(hit[0]).indexOf("2.3 行") >= 0, hit[0]);
  });

  // ---- ケース15: 行数が十分なら「送信組立て」警告を出さない（誤検知防止） ----
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: T0 - 5000, stage: "batch-send", emitStage: "batch-send", cueCount: 20, coalescedJobs: 8, queueUrgent: 6, queueFuture: 3, activeBatches: 1, minuteSendsUsed: 5, minuteCap: 5, model: "gemini-3.1-flash-lite" },
      { ts: T0 - 4000, stage: "batch-send", emitStage: "batch-send", cueCount: 18, coalescedJobs: 7, queueUrgent: 2, queueFuture: 1, activeBatches: 1, minuteSendsUsed: 5, minuteCap: 5, model: "gemini-3.1-flash-lite" }
    ]
  };
  const r15 = await capture();

  test("35. 1送信あたり行数が十分なら送信組立てを疑わない（旧誤検知の再来を防ぐ）", () => {
    assert.strictEqual(r15.throughput.meanCueCountPerSend, 19);
    assert.strictEqual(
      r15.notes.filter((n) => String(n).indexOf("律速候補: 送信組立て") >= 0).length,
      0,
      JSON.stringify(r15.notes)
    );
    // 上限・残積の既存警告は維持される
    assert.ok(r15.notes.some((n) => String(n).indexOf("分辺り送信上限") >= 0), JSON.stringify(r15.notes));
    assert.ok(r15.notes.some((n) => String(n).indexOf("キューに残積") >= 0), JSON.stringify(r15.notes));
  });

  // ---- ケース16: 桶の実重複と見かけ衝突の分離（multiBucketCues の誤検知修正） ----
  const keyFor = (path, model, ctx) =>
    "sp_cache_r11_" + encodeURIComponent(path) + "_gemini_" + encodeURIComponent(model) +
    "_kotera_" + (ctx || "ctx0");
  const linesFor = (ids) => {
    const out = {};
    for (const id of ids) out["cue" + SEP + id + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0"] = { trans: "訳_" + id };
    return out;
  };
  const bucketPayload = (model, ids) => ({
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: model, lines: linesFor(ids)
  });
  delete store.sp_diag_capture_v1;
  store.sp_diag = true;
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  // 別ケースの桶が残っていると集計が混ざるため、sp_cache_r* は先に消す
  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  store[keyFor("/ep/d1", "gemini-flash-lite-latest")] = bucketPayload("gemini-flash-lite-latest", ["s1", "s2"]);
  store[keyFor("/ep/d2", "gemini-3.1-flash-lite")] = bucketPayload("gemini-3.1-flash-lite", ["s1", "s2"]);
  store[keyFor("/ep/d1", "gemini-3.1-flash-lite")] = bucketPayload("gemini-3.1-flash-lite", ["s1"]);
  store.sp_diag_logs_v1 = { logs: [] };
  const r16 = await capture();

  test("36. 実重複（同一エピソード同一 cueId）だけ数える", () => {
    assert.strictEqual(r16.cueIdInMultiBuckets, 1, "実重複=" + r16.cueIdInMultiBuckets);
    assert.strictEqual(r16.cueIdInMultiBucketsNaive, 2, "naive=" + r16.cueIdInMultiBucketsNaive);
    assert.strictEqual(r16.crossEpisodeCueIdCollisions, 1, "衝突=" + r16.crossEpisodeCueIdCollisions);
  });

  test("37. エピソード単位で桶と重複を寄せる（上位から並ぶ）", () => {
    const d1 = r16.cacheEpisodes.find((e) => e.path === "/ep/d1");
    const d2 = r16.cacheEpisodes.find((e) => e.path === "/ep/d2");
    assert.ok(d1 && d2, "episode 集計が無い: " + JSON.stringify(r16.cacheEpisodes.map((e) => e.path)));
    assert.strictEqual(d1.bucketCount, 2);
    assert.strictEqual(d1.dupedCues, 1);
    assert.strictEqual(d2.bucketCount, 1);
    assert.strictEqual(d2.dupedCues, 0);
    assert.strictEqual(r16.cacheEpisodes[0].path, "/ep/d1", "実重複順の並び不正");
    assert.ok(r16.cacheTotalBytes > 0, "bytes が無い");
    assert.strictEqual(r16.cacheBuckets[0].path, "/ep/d1", "buckets に path が無い");
  });

  test("38. 実重複と見かけ衝突を別の note で出す（整理対象は実重複のみ）", () => {
    assert.ok(
      r16.notes.some((n) => String(n).indexOf("実重複(rebind) 1 件") >= 0 && String(n).indexOf("/ep/d1=1") >= 0),
      JSON.stringify(r16.notes)
    );
    assert.ok(
      r16.notes.some((n) => String(n).indexOf("見かけ衝突 1 件") >= 0),
      JSON.stringify(r16.notes)
    );
    assert.ok(
      !r16.notes.some((n) => String(n).indexOf("同一 cueId が 2 件で複数桶") >= 0),
      "旧誤検知文言が残っている"
    );
  });

  test("39. parseCacheKeyShape は path の _ / 不正 engine / legacy を扱う", () => {
    const p = bg.parseCacheKeyShape(
      "sp_cache_r11_" + encodeURIComponent("/ep/1_a") + "_gemini_" +
      encodeURIComponent("gemini-flash-lite-latest") + "_kotera_ctx1"
    );
    assert.strictEqual(p.path, "/ep/1_a", "path=" + (p && p.path));
    assert.strictEqual(p.model, "gemini-flash-lite-latest");
    assert.strictEqual(p.engine, "gemini");
    assert.strictEqual(p.style, "kotera");
    assert.strictEqual(p.ctx, "ctx1");
    assert.strictEqual(p.rev, 11);
    assert.strictEqual(
      bg.parseCacheKeyShape("sp_cache_r11_%2Fep_gemini-2_gemini-flash-lite-latest_kotera_ctx0"),
      null, "不正 engine を通した"
    );
    assert.strictEqual(bg.parseCacheKeyShape("sp_cache_old_key"), null, "legacy を弾いていない");
    assert.strictEqual(
      bg.parseCacheKeyShape("sp_cache_r11_%2Fep_deepl_deepl-free_simple_ctx0").engine, "deepl");
  });

  // ---- ケース17: 設定差（rev / style）による重複は rebind 重複と分ける ----
  const MODEL_A = "gemini-flash-lite-latest";
  const keyRev = (rev, path, model, style, ctx) =>
    "sp_cache_r" + rev + "_" + encodeURIComponent(path) + "_gemini_" + encodeURIComponent(model) +
    "_" + style + "_" + ctx;
  const linesA = linesFor(["s1", "s2"]);
  const pay = (model, lines) => ({
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: model, lines
  });

  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  store[keyRev(11, "/ep/rev", MODEL_A, "kotera", "ctx0")] = pay(MODEL_A, linesA);
  store[keyRev(10, "/ep/rev", MODEL_A, "kotera", "ctx0")] = pay(MODEL_A, linesA);
  store[keyRev(11, "/ep/sty", MODEL_A, "kotera", "ctx0")] = pay(MODEL_A, linesA);
  store[keyRev(11, "/ep/sty", MODEL_A, "simple", "ctx0")] = pay(MODEL_A, linesA);
  store.sp_diag_logs_v1 = { logs: [] };
  const r17 = await capture();

  test("40. rev 違い（旧世代の桶）は rebind 重複に数えず設定差へ回す", () => {
    assert.strictEqual(r17.dupeAcrossRevisions >= 2, true, "rev 違いを数えていない: " + r17.dupeAcrossRevisions);
    const revPath = r17.cacheEpisodes.find((e) => e.path === "/ep/rev");
    assert.ok(revPath && revPath.bucketCount === 2, "桶がまとまっていない: " + JSON.stringify(r17.cacheEpisodes));
    assert.strictEqual(revPath.dupedCues, 0, "rev 違いを実重複にした");
    const rows = r17.cacheBuckets.filter((b) => b.path === "/ep/rev");
    assert.deepStrictEqual(rows.map((b) => b.rev).sort((a, c) => a - c), [10, 11], "buckets に rev が無い");
  });

  test("41. style 違い（kotera / simple）も実重複に数えない", () => {
    const sty = r17.cacheEpisodes.find((e) => e.path === "/ep/sty");
    assert.ok(sty, "/ep/sty 集計が無い");
    assert.strictEqual(sty.bucketCount, 2);
    assert.strictEqual(sty.dupedCues, 0, "style 違いを実重複にした");
    assert.strictEqual(r17.dupeAcrossStyles >= 2, true, "style 違いを数えていない: " + r17.dupeAcrossStyles);
    assert.strictEqual(r17.cueIdInMultiBuckets, 0, "設定差だけを整理対象に数えた");
    assert.ok(
      r17.notes.some((n) => String(n).indexOf("設定差の重複") >= 0 && String(n).indexOf("整理対象外") >= 0),
      JSON.stringify(r17.notes)
    );
  });

  // ---- ケース18: 同一桶内の複数 lineKey（prevLines マージで旧キー残存） ----
  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  {
    const lines = {};
    lines["cue" + SEP + "s1" + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0"] = { trans: "訳一" };
    lines["cue" + SEP + "s1" + SEP + "10.4" + SEP + "12.6" + SEP + "" + SEP + "0"] = { trans: "訳一（古い時刻）" };
    lines["cue" + SEP + "s2" + SEP + "20" + SEP + "22" + SEP + "" + SEP + "0"] = { trans: "訳二" };
    store[keyRev(11, "/ep/key", MODEL_A, "kotera", "ctx0")] = pay(MODEL_A, lines);
  }
  store.sp_diag_logs_v1 = { logs: [] };
  const r18 = await capture();

  test("42. 同一 cueId に複数 lineKey が残る状態を検出し、件数と最大数を出す", () => {
    assert.strictEqual(r18.cueIdMultiKeySameBucket, 1, "検出数=" + r18.cueIdMultiKeySameBucket);
    assert.strictEqual(r18.maxKeysPerCue, 2, "最大=" + r18.maxKeysPerCue);
    const row = r18.cacheBuckets.find((b) => b.path === "/ep/key");
    assert.strictEqual(row.entries, 3, "entries 不正");
    assert.strictEqual(row.cueIdCount, 3, "cueIdCount 不正");
    assert.strictEqual(row.multiKeyCues, 1, "桶単位の multiKeyCues が無い");
    assert.strictEqual(row.maxKeysPerCue, 2);
    assert.ok(
      r18.notes.some((n) => String(n).indexOf("同一桶内で cueId 1 つに複数 lineKey 1 件") >= 0),
      JSON.stringify(r18.notes)
    );
  });


  // ---- ケース19: 桶キーのモデルと payload.__model の不一致 ----
  const MODEL_B = "gemini-3.1-flash-lite";
  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  {
    const lines = linesFor(["s1", "s2"]);
    const kB1 = keyRev(11, "/ep/mis", MODEL_A, "kotera", "ctx0");
    const kB2 = keyRev(11, "/ep/mis", MODEL_B, "kotera", "ctx0");
    // kB1 の payload だけ __model が MODEL_B に書き換わっている（carry-over 保存の想定）
    store[kB1] = { __format: "cue_v2", __revision: 11, __engine: "gemini", __model: MODEL_B, lines };
    store[kB2] = { __format: "cue_v2", __revision: 11, __engine: "gemini", __model: MODEL_B, lines };
  }
  store.sp_diag_logs_v1 = { logs: [] };
  const r19 = await capture();

  test("43. キー側モデルと payload.__model の不一致を検出し、重複集計はキー基準", () => {
    assert.strictEqual(r19.modelMismatchBuckets.length, 1, JSON.stringify(r19.modelMismatchBuckets));
    assert.strictEqual(r19.modelMismatchBuckets[0].keyModel, MODEL_A, "キー側モデルが出ていない");
    assert.strictEqual(r19.modelMismatchBuckets[0].payloadModel, MODEL_B);
    const rows = r19.cacheBuckets.filter((b) => b.path === "/ep/mis");
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows.filter((b) => b.modelMismatch).length, 1, "buckets[].modelMismatch が無い");
    // payload が同じ名前でも、キーが違えば別桶＝rebind による実重複として数える
    assert.strictEqual(r19.cueIdInMultiBuckets, 2, "キー基準で重複を数えていない: " + r19.cueIdInMultiBuckets);
    assert.ok(r19.notes.some((n) => String(n).indexOf("payload.__model の不一致 1 個") >= 0), JSON.stringify(r19.notes));
  });


  // ---- ケース20: lineKey 多重保存の「どこが違うか」を型で決める ----
  test("44. classifyLineKeyVariants: ctxfp 違いだけ／時刻ズレ／話者ズレを区別する", () => {
    const K = (cueId, start, end, sp, fp) =>
      ["cue", cueId, start, end, sp, "0", "ctxfp", fp].join(SEP);
    const f1 = "ctxp1:x:A:prior";
    const f2 = "ctxp1:x:B:prior";
    let k1 = K("c1", "1", "2", "", f1);
    let k2 = K("c1", "1", "2", "", f2);
    let r = bg.classifyLineKeyVariants([k1, k2], (k) => (k === k1 ? "同じ訳" : "同じ訳"));
    assert.strictEqual(r.type, "ctxfp_only", r.type);
    assert.deepStrictEqual(r.diffIdx, [7], "diffIdx 不正: " + JSON.stringify(r.diffIdx));
    assert.strictEqual(r.transSame, true);
    assert.strictEqual(r.transCount, 1);

    r = bg.classifyLineKeyVariants([K("c1", "1", "2", "", f1), K("c1", "1.4", "2.6", "", f1)], () => "訳");
    assert.strictEqual(r.type, "time_drift", r.type);
    assert.deepStrictEqual(r.diffIdx, [2, 3], JSON.stringify(r.diffIdx));

    k1 = K("c1", "1", "2", "", f1);
    k2 = K("c1", "1", "2", "Cartman", f1);
    r = bg.classifyLineKeyVariants([k1, k2], (k) => (k === k1 ? "訳A" : "訳B"));
    assert.strictEqual(r.type, "speaker_drift", r.type);
    assert.strictEqual(r.transSame, false, "訳文が違うのに transSame");
    assert.strictEqual(r.transCount, 2);

    // ctxfp 有／無の違い（6部品 ↔ 8部品）は旧実装だと mixed に落ちていた。修正後は ctxfp_only
    const shortKey = "cue" + SEP + "c1" + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0";
    r = bg.classifyLineKeyVariants([shortKey, k1], () => "訳");
    assert.strictEqual(r.type, "ctxfp_only", "ctxfp 有無の違いを mixed に落とした: " + r.type);
    assert.strictEqual(r.fpPresenceMismatch, true);
    assert.strictEqual(r.lenMismatch, true, "lenMismatch は事実として立つ");
    // ★Fix 4a: 短い方 = ベースキー別名（読みは ctxfp付き→ベースの順）。2キーとも残すのが正しい
    assert.strictEqual(r.hasBaseAlias, true);
    assert.strictEqual(r.hasFpKey, true);
    assert.strictEqual(r.keepAtLeast, 2, "ベース+ctxfp を保持しない計算になっている");

    r = bg.classifyLineKeyVariants([k1, k2], () => "訳");
    assert.strictEqual(r.hasBaseAlias, false, "全キー ctxfp 付きなのにベース別名ありとした");
    assert.strictEqual(r.keepAtLeast, 1, "ctxfp キーは 1 個保持でよい");

    // 本当に本体が違う（start 相違＋ctxfp 有無）なら mixed のまま
    const shortKey2 = "cue" + SEP + "c1" + SEP + "1.4" + SEP + "2" + SEP + "" + SEP + "0";
    r = bg.classifyLineKeyVariants([shortKey2, k1], () => "訳");
    assert.strictEqual(r.type, "mixed", "本体が違うのに ctxfp_only 化けた: " + r.type);
    // 2件でも差がゼロ（同一キー）は identical_key（防御的。実データでは Map の key により起きない）
    r = bg.classifyLineKeyVariants([k1, k1], () => "訳");
    assert.strictEqual(r.type, "identical_key", r.type);
    assert.deepStrictEqual(r.diffIdx, []);
    assert.strictEqual(bg.classifyLineKeyVariants(["a"], () => "x").type, "unknown", "1件は型分けしない");
  });

  const misBucket = keyRev(11, "/ep/mk", MODEL_A, "kotera", "ctx1");
  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  {
    const mk = (id, start, end, fp) => ["cue", id, start, end, "", "0", "ctxfp", fp].join(SEP);
    store[misBucket] = {
      __format: "cue_v2", __revision: 11, __engine: "gemini", __model: MODEL_A,
      lines: {
        // cueId・時刻は同一、ctxfp だけ 6 世代違う（実測の iccjhj 桶と同じ形）
        [mk("s1", "10", "12", "ctxp1:s1:A:prior")]: { trans: "訳一" },
        [mk("s1", "10", "12", "ctxp1:s1:B:prior")]: { trans: "訳一" },
        [mk("s1", "10", "12", "ctxp1:s1:C:prior")]: { trans: "訳一" },
        [mk("s1", "10", "12", "ctxp1:s1:D:prior")]: { trans: "訳一" },
        [mk("s1", "10", "12", "ctxp1:s1:E:prior")]: { trans: "訳一" },
        [mk("s1", "10", "12", "ctxp1:s1:F:prior")]: { trans: "訳一" },
        // 訳文が違うケースは GC 対象外にしたい
        [mk("s2", "20", "22", "ctxp1:s2:A:prior")]: { trans: "訳二" },
        [mk("s2", "20", "22", "ctxp1:s2:B:prior")]: { trans: "訳二（別世代の言い回し）" },
        // 単一キーは何にも数えない
        [mk("s3", "30", "32", "ctxp1:s3:A:prior")]: { trans: "訳三" },
        // 実測の大半これ: 旧キーは ctxfp 無し（6部品）、新キーは ctxfp 有り（8部品）
        ["cue" + SEP + "s5" + SEP + "50" + SEP + "52" + SEP + "" + SEP + "0"]: { trans: "訳五" },
        [mk("s5", "50", "52", "ctxp1:s5:A:prior")]: { trans: "訳五" },
        [mk("s5", "50", "52", "ctxp1:s5:B:prior")]: { trans: "訳五" }
      }
    };
  }
  store.sp_diag_logs_v1 = { logs: [] };
  const r20 = await capture();

  test("45. 実測型の多重保存を ctxfpOnly として数え、安全削除可能数を出す", () => {
    // s1(6) / s2(2) / s5(ctxfp 有無混在 3) の 3 グループ
    assert.strictEqual(r20.cueIdMultiKeySameBucket, 3, "cue数=" + r20.cueIdMultiKeySameBucket);
    assert.strictEqual(r20.maxKeysPerCue, 6, "最大キー数=" + r20.maxKeysPerCue);
    assert.strictEqual(r20.multiKeyDiffProfile.ctxfpOnly, 3, JSON.stringify(r20.multiKeyDiffProfile));
    assert.strictEqual(r20.multiKeyDiffProfile.mixed, 0, "ctxfp 有無違いを mixed に落とした");
    assert.strictEqual(r20.multiKeyDiffProfile.timeDrift, 0);
    // s1: 値だけ違い、s5: 有無違い、s2: 値だけ違い
    assert.strictEqual(r20.multiKeyDiffProfile.ctxfpPresenceMismatch, 1, "有無違いを分けていない");
    assert.strictEqual(r20.multiKeyDiffProfile.ctxfpValueOnly, 2, "値だけ違いを分けていない");
    assert.strictEqual(r20.multiKeyDiffProfile.transSame, 2, "訳文同一の組を数えていない");
    assert.strictEqual(r20.multiKeyDiffProfile.transDiffers, 1);
    // s1 は 6 キー中 5 個、s5 は 3 キー中「ベース1+ctxfp1」を残すので 1 個だけ。s2 は訳文が違うので 0
    assert.strictEqual(r20.multiKeyDiffProfile.gcProtectedAliasKeys, 1, "別名保護を数えていない");
    assert.strictEqual(r20.multiKeyGcDroppableKeys, 6, "droppable=" + r20.multiKeyGcDroppableKeys);
    assert.strictEqual(r20.multiKeySamples[0].variantType, "ctxfp_only");
    assert.deepStrictEqual(r20.multiKeySamples[0].diffIdx, [7]);
    assert.strictEqual(r20.multiKeySamples[0].keyParts[0].length, 8, "keyParts が全 field を出していない");
    assert.ok(
      r20.notes.some((n) =>
        String(n).indexOf("差の種類: ctxfpOnly=3") >= 0 &&
        String(n).indexOf("有無違い=1") >= 0 &&
        String(n).indexOf("値だけ違い=2") >= 0 &&
        String(n).indexOf("削除禁止") >= 0 &&
        String(n).indexOf("未実施") >= 0),
      JSON.stringify(r20.notes)
    );
  });

  // ---- ケース21: 容量測定の単位（chars / UTF-8 / UTF-16）と storage 内訳 ----
  test("47. measureTextUnits は ASCII 2・3・4 バイトを正しく数える", () => {
    assert.deepStrictEqual(bg.measureTextUnits("abc"), { chars: 3, utf8: 3, utf16: 6 });
    assert.deepStrictEqual(bg.measureTextUnits("あ"), { chars: 1, utf8: 3, utf16: 2 });
    assert.deepStrictEqual(bg.measureTextUnits("川A"), { chars: 2, utf8: 4, utf16: 4 });
    assert.deepStrictEqual(bg.measureTextUnits("🙂"), { chars: 2, utf8: 4, utf16: 4 }, "サロゲート");
    assert.deepStrictEqual(bg.measureTextUnits(null), { chars: 0, utf8: 0, utf16: 0 });
    assert.deepStrictEqual(bg.measureTextUnits(""), { chars: 0, utf8: 0, utf16: 0 });
  });

  const jpLines = {};
  for (let i = 0; i < 20; i++) jpLines["cue" + SEP + "jp" + i + SEP + "1" + SEP + "2" + SEP + "" + SEP + "0"] = { trans: "日本語の訳文その" + i };
  Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).forEach((k) => delete store[k]);
  store[keyRev(11, "/ep/jp", MODEL_A, "kotera", "ctx0")] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: MODEL_A, lines: jpLines
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_diag_logs_v1 = { logs: [{ ts: T0 - 1000, stage: "render", emitStage: "render", currentTime: 1, shownCueIds: ["jp1"], translatedFlags: [true], resolveOutcomes: ["hit"] }] };
  delete store.sp_diag_capture_v1;
  const r21 = await capture();

  test("48. 桶の bytes は UTF-8 バイト（chars より大きい）", () => {
    const row = r21.cacheBuckets.find((b) => b.path === "/ep/jp");
    assert.ok(row, "/ep/jp の桶が無い");
    assert.ok(row.chars > 0 && row.bytes >= row.chars, "bytes/chars が不正: " + JSON.stringify(row));
    assert.strictEqual(row.utf16Bytes, row.chars * 2, "utf16 が chars×2 でない");
    assert.ok(r21.cacheTotalChars > 0 && r21.cacheTotalBytes >= r21.cacheTotalChars);
  });

  test("49. storage 内訳（桶 / diag / runtime / 残り）と同じ単位で並ぶ", () => {
    const f = r21.storageFootprint;
    assert.ok(f, "storageFootprint が無い");
    assert.strictEqual(f.cacheUtf8, r21.cacheTotalBytes);
    assert.strictEqual(r21.cacheTotalBytesUnit, "utf8", "cacheTotalBytes の単位が宣言されていない");
    assert.ok(f.diagLogsUtf8 > 0, "diag ログを測っていない");
    assert.strictEqual(f.diagLogsEntries, 1);
    assert.strictEqual(f.runtimeUtf8 > 0, true, "runtime を測っていない");
    assert.ok(typeof f.residualUtf8 === "number", "residual が数値でない");
    assert.ok(f.cacheSharePct > 0 && f.diagSharePct >= 0, "占有率が不正");
    assert.ok(
      r21.notes.some((n) => String(n).indexOf("storage 内訳（UTF-8 換算）") >= 0),
      JSON.stringify(r21.notes)
    );
    assert.ok(r21.reportText.indexOf("\"cacheUtf8\"") >= 0, "STORAGE 行に内訳が無い");
    assert.ok(r21.reportText.indexOf("\"diagUtf8\"") >= 0, "STORAGE 行に diag が無い");
  });

  test("50. 単位を混ぜた旧測定（chars=バイト）に戻すと日本語で過小になる", () => {
    const row = r21.cacheBuckets.find((b) => b.path === "/ep/jp");
    // 日本語訳を含むため UTF-8 は code unit 数より確実に大きい（旧実測の「4.93M」が chars であった根拠）
    assert.ok(row.bytes > row.chars, "UTF-8 が chars を上回っていない（日本語fixture不正）");
    const ratio = Math.round((row.bytes / row.chars) * 100) / 100;
    assert.ok(ratio > 1.2, "比率が小さすぎる: " + ratio);
  });


  await test("51. 保存スキップ（cache-save-skipped-stale-session）を phase/理由で集計する", async () => {
    store.sp_diag = true;
    store.sp_diag_logs_v1 = {
      logs: [
        {
          ts: T0 + 500,
          stage: "cache-save-skipped-stale-session",
          emitStage: "cache-save-skipped-stale-session",
          phase: "pre",
          reason: "cache_key_moved",
          key: "sp_cache_r11_%2Fep%2Fjp_gemini_x_kotera_ctx0",
          liveKey: "sp_cache_r11_%2Fep%2Fjp_gemini_y_kotera_ctx0",
          droppedEntries: 4
        },
        {
          ts: T0 + 600,
          stage: "cache-save-skipped-stale-session",
          emitStage: "cache-save-skipped-stale-session",
          phase: "post",
          reason: "model_changed",
          droppedEntries: 3
        },
        {
          ts: T0 + 700,
          stage: "cache-save-skipped-stale-session",
          emitStage: "cache-save-skipped-stale-session",
          phase: "pre",
          reason: "cache_key_moved",
          droppedEntries: 1
        }
      ]
    };
    const r22 = await capture();
    const s = r22.cacheSaveSkipped;
    assert.ok(s, "cacheSaveSkipped が無い");
    assert.strictEqual(s.events, 3, "events=" + s.events);
    assert.strictEqual(s.pre, 2, "pre=" + s.pre);
    assert.strictEqual(s.post, 1, "post=" + s.post);
    assert.strictEqual(s.droppedEntries, 8, "droppedEntries=" + s.droppedEntries);
    assert.strictEqual(s.reasons.cache_key_moved, 2, JSON.stringify(s.reasons));
    assert.strictEqual(s.reasons.model_changed, 1, JSON.stringify(s.reasons));
    assert.ok(
      r22.notes.some((n) => String(n).indexOf("保存スキップ（受理済みだが桶に載らない）3 件") >= 0),
      JSON.stringify(r22.notes)
    );
  });


  // ===== §10.6 測定盲区の解消（A/B/D: background.js のみ・content.js 不変） =====

  const gapKey = "sp_cache_r11_" + encodeURIComponent("/ep/gap") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  delete store[diffKey];
  store.sp_diag = true;
  store[gapKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-3.1-flash-lite",
    lines: {
      ["cue" + SEP + "donly" + SEP + "10" + SEP + "12" + SEP + "Stan" + SEP + "0"]: { trans: "訳D", orig: "Line D" }
    }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = "gemini-3.1-flash-lite";
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 5000, stage: "cache-token", emitStage: "cache-token",
        cacheToken: "gemini-3.1-flash-lite", activeModelId: "gemini-3.1-flash-lite"
      },
      // render は別 cue のみ。donly は render に一度も出てこない＝表示側キーが存在しない
      {
        ts: T0 - 4000, stage: "render", emitStage: "render", currentTime: 11,
        shownCueIds: ["other"], translatedFlags: [true], resolveOutcomes: ["hit"],
        keyParts: [["cue", "other", "10", "12", "Stan", "0"]]
      },
      {
        ts: T0 - 3000, stage: "untranslated-report", emitStage: "untranslated-report",
        episode: "/ep/gap", count: 1,
        items: [{ cueId: "donly", currentTime: 11, reason: "保存エントリなし", resolveOutcome: "no_entry" }]
      }
    ]
  };
  const rGap = await capture();

  await test("52. D層（render 未通過）を対象に含め、比較不能を 0件と区別する", () => {
    const t = rGap.triage.find((x) => x.cueId === "donly");
    assert.ok(t, "D層の cue が triage に無い: " + JSON.stringify(rGap.triage.map((x) => x.cueId)));
    assert.strictEqual(t.layer, "D_保存済みで未描画");
    assert.strictEqual(rGap.delay.stuckCount, 0, "stuck が立っている（旧 filter では此処で弾かれていた）: " + JSON.stringify(rGap.delay.stuckCues));
    assert.ok(rGap.keyDiffTargeted >= 1, "targeted が立っていない: " + rGap.keyDiffTargeted);
    const d = rGap.keyDiff.find((x) => x.cueId === "donly");
    assert.ok(d, "keyDiff に D層が入っていない（filter 拡張が効いていない）");
    assert.strictEqual(d.dispSide, "absent");
    assert.strictEqual(d.cause, "disp_absent");
    assert.strictEqual(d.compared, false);
    assert.strictEqual(d.displayKey, null);
    assert.strictEqual(rGap.keyDiffSummary.compared, 0, JSON.stringify(rGap.keyDiffSummary));
    assert.ok(rGap.keyDiffSummary.dispSideAbsent >= 1, JSON.stringify(rGap.keyDiffSummary));
    assert.ok(
      rGap.notes.some((n) => String(n).indexOf("比較 0 件") >= 0),
      "notes に比較不能が出ない: " + JSON.stringify(rGap.notes)
    );
  });

  await test("53. 従来ケース（表示側キーあり）は非退化で cause / 桶キーが出る", () => {
    assert.strictEqual(r8.keyDiff.length, 1, "件数が変わった（非退化でない）: " + r8.keyDiff.length);
    const d = r8.keyDiff[0];
    assert.strictEqual(d.dispSide, "present");
    assert.strictEqual(d.compared, true);
    assert.strictEqual(d.cause, "ctxfp_only", JSON.stringify(d));
    assert.ok(d.storedBucketKey, "三点目の軸（桶キー）が無い");
    assert.strictEqual(typeof d.storedBucketIsLive, "boolean");
    assert.strictEqual(r8.keyDiffSummary.compared, 1, JSON.stringify(r8.keyDiffSummary));
    assert.strictEqual(r8.keyDiffSummary.dispSideAbsent, 0);
    assert.strictEqual(r8.keyDiffSummary.truncated, false);
  });


  store[gapKey].lines["cue" + SEP + "donly2" + SEP + "20" + SEP + "22" + SEP + "Stan" + SEP + "0"] =
    { trans: "訳D2", orig: "Line D2" };
  store.sp_diag_logs_v1.logs.push({
    ts: T0 - 2000, stage: "untranslated-report", emitStage: "untranslated-report",
    episode: "/ep/gap", count: 2,
    items: [
      { cueId: "donly", currentTime: 11, reason: "保存エントリなし", resolveOutcome: "no_entry" },
      { cueId: "donly2", currentTime: 21, reason: "保存エントリなし", resolveOutcome: "no_entry" }
    ]
  });
  const rLim = await capture({ keyDiffLimit: 1 });

  await test("54. keyDiffLimit で打ち切り、truncated と「対象 N 件中 M 件」が出ます", () => {
    assert.strictEqual(rLim.keyDiffTargeted, 2, "targeted=" + rLim.keyDiffTargeted);
    assert.strictEqual(rLim.keyDiff.length, 1, "limit が効いていない");
    assert.strictEqual(rLim.keyDiffTruncated, true);
    assert.strictEqual(rLim.keyDiffSummary.truncated, true);
    assert.ok(
      rLim.notes.some((n) => String(n).indexOf("だけ比較") >= 0),
      "打ち切りの notes が無い: " + JSON.stringify(rLim.notes)
    );
  });

  await test("55. reportText の KEYDIFF 行に targeted / compared / dispSideAbsent が出る", () => {
    const line = rLim.reportText.split("\n").find((l) => l.indexOf("KEYDIFF") === 0) || "";
    assert.ok(line.indexOf('"targeted"') >= 0, line.slice(0, 200));
    assert.ok(line.indexOf('"compared"') >= 0, line.slice(0, 200));
    assert.ok(line.indexOf('"dispSideAbsent"') >= 0, line.slice(0, 200));
    assert.ok(line.indexOf('"causeCounts"') >= 0, line.slice(0, 200));
  });

  // ---- 三点比較（表示側キー / 保存 lineKey / どの桶か）----
  const liveK = "sp_cache_r11_" + encodeURIComponent("/ep/km") + "_gemini_" +
    encodeURIComponent("gemini-flash-lite-latest") + "_kotera_ctx1";
  const otherK2 = "sp_cache_r11_" + encodeURIComponent("/ep/km") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  delete store[gapKey];
  store[liveK] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-flash-lite-latest", lines: {}
  };
  const kmLine = ["cue", "km", "30", "32", "Stan", "0", "ctxfp", "fpX"].join(SEP);
  store[otherK2] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini",
    __model: "gemini-3.1-flash-lite", lines: { [kmLine]: { trans: "訳K", orig: "Line K" } }
  };
  store.sp_gemini_runtime_v1 = baseRuntime(null);
  store.sp_gemini_runtime_v1.activeModelId = "gemini-flash-lite-latest";
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 9000, stage: "cache-token", emitStage: "cache-token",
        cacheToken: "gemini-flash-lite-latest", activeModelId: "gemini-flash-lite-latest"
      },
      // 表示側キーは 保存側と完全一致。なのに miss する ＝ 読んでいる桶が違いそう
      ...[8000, 7000, 6000].map((back, i) => ({
        ts: T0 - back, stage: "render", emitStage: "render", currentTime: 31 + i * 0.4,
        shownCueIds: ["km"], translatedFlags: [false], resolveOutcomes: ["miss"],
        keyParts: [["cue", "km", "30", "32", "Stan", "0", "ctxfp", "fpX"]]
      }))
    ]
  };
  const rKm = await capture();

  await test("56. 三点比較: 完全一致だが別桶に居る訳を key_match / 非live 桶として分ける", () => {
    const d = rKm.keyDiff.find((x) => x.cueId === "km");
    assert.ok(d, "km が keyDiff に無い: " + JSON.stringify(rKm.keyDiff));
    assert.strictEqual(d.dispSide, "present");
    assert.strictEqual(d.matchesAnyStored, true);
    assert.strictEqual(d.cause, "key_match", JSON.stringify(d));
    assert.strictEqual(d.storedModel, "gemini-3.1-flash-lite");
    assert.strictEqual(d.storedBucketIsLive, false, "live 桶以外を live と判定した");
    assert.ok(d.storedBucketKey && d.storedBucketKey.indexOf("gemini-3.1-flash-lite") > 0, d.storedBucketKey);
    assert.ok(rKm.keyDiffSummary.causeCounts.key_match >= 1, JSON.stringify(rKm.keyDiffSummary.causeCounts));
    assert.ok(
      rKm.notes.some((n) => String(n).indexOf("バケット選択側の問題") >= 0),
      "桶選択側の note が消えた（非退化）: " + JSON.stringify(rKm.notes)
    );
  });

  // ===== diag 軽量化（保存スリム化 ＋ spgtTrimDiagLogs） =====

  const slimFp = "ctxfp" + SEP + "y".repeat(220);
  for (let i = 0; i < 12; i++) {
    const mk = "sp_cache_r11_" + encodeURIComponent("/ep/slim") + "_gemini_" +
      encodeURIComponent("gemini-lite-slim-" + i) + "_kotera_ctx1";
    store[mk] = {
      __format: "cue_v2", __revision: 11, __engine: "gemini",
      __model: "gemini-lite-slim-" + i,
      lines: { ["cue" + SEP + "c1" + SEP + "1" + SEP + "2" + SEP + "Stan" + SEP + "0" + SEP + slimFp]: { trans: "訳" + i } }
    };
  }
  const bucketsBefore = Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).length;
  const rSlim = await capture();
  const slimStored = JSON.parse(JSON.stringify(store.sp_diag_capture_v1.payload));
  const rFull = await capture({ storeFullCapture: true });
  const fullStored = JSON.parse(JSON.stringify(store.sp_diag_capture_v1.payload));

  await test("57. buildSlimCapturePayload は配列と長文を削り、入力を汚さない", () => {
    const big = { caches: [], notes: [] };
    for (let i = 0; i < 14; i++) {
      big.caches.push({ key: "sp_cache_r11_x_" + i, lines: { a: { trans: "あ".repeat(200) } } });
    }
    const out = bg.buildSlimCapturePayload(big);
    assert.strictEqual(out.payload.caches.length, 10, "caches が上限 10 に切れていない");
    assert.ok(
      out.cuts.arrays.some((c) => c.key === "caches" && c.from === 14 && c.to === 10),
      JSON.stringify(out.cuts.arrays)
    );
    assert.ok(out.payload.caches[0].lines.a.trans.length < 200, "長文が丸まらない");
    assert.ok(out.cuts.str >= 1, "longStrings が計上されていない");
    assert.ok(out.payload.__slim && out.payload.__slim.arrayCuts.length >= 1, "__slim が無い");
    assert.strictEqual(big.caches.length, 14, "入力を汚した（非破壊であるべき）");
  });

  await test("58. capture の保存はスリム／返り値は完全。storeFullCapture で全量に戻す", () => {
    assert.strictEqual(rSlim.captureStorage.mode, "slim", JSON.stringify(rSlim.captureStorage));
    assert.ok(Array.isArray(rSlim.caches) && rSlim.caches.length >= 11, "console 側 caches が少ない: " + (rSlim.caches || []).length);
    const p = slimStored;
    assert.ok(p.__slim, "保存 payload に __slim が無い");
    assert.ok(p.caches.length <= 10, "保存側が切り詰められていない: " + p.caches.length);
    assert.ok(rSlim.caches.length > p.caches.length, "console と保存の件数が変わらない");
    assert.ok(rSlim.captureStorage.fullBytes > rSlim.captureStorage.slimBytes, "削減が計上されていない");
    assert.ok(
      rSlim.notes.some((n) => String(n).indexOf("sp_diag_capture_v1 にも保存済み（slim") >= 0),
      JSON.stringify(rSlim.notes)
    );
    assert.strictEqual(rFull.captureStorage.mode, "full");
    const p2 = fullStored;
    assert.ok(!p2.__slim, "全量保存なのに __slim が入っている");
    assert.strictEqual(p2.caches.length, rFull.caches.length, "全量保存で件数が一致しない");
    assert.strictEqual(rFull.captureStorage.fullBytes, rFull.captureStorage.savedBytes);
  });

  store.sp_diag_logs_v1 = {
    logs: Array.from({ length: 40 }, (unused, i) => ({
      ts: T0 - (40 - i) * 1000,
      stage: i % 2 ? "render" : "batch-send",
      emitStage: i % 2 ? "render" : "batch-send",
      currentTime: i
    }))
  };
  const trimDry = await bg.spgtTrimDiagLogs({ maxEntries: 10 });
  const logsAfterDry = store.sp_diag_logs_v1.logs.length;
  const trimApply = await bg.spgtTrimDiagLogs({ maxEntries: 10, apply: true });
  const bucketsAfter = Object.keys(store).filter((k) => k.indexOf("sp_cache_r") === 0).length;
  const trimAgain = await bg.spgtTrimDiagLogs({ maxEntries: 10 });

  await test("59. spgtTrimDiagLogs は dry-run 既定（apply なしでは書き込まない）", () => {
    assert.strictEqual(trimDry.applied, false, "dry-run で applied=true");
    assert.strictEqual(trimDry.beforeEntries, 40);
    assert.strictEqual(trimDry.afterEntries, 10);
    assert.strictEqual(trimDry.removedEntries, 30);
    assert.ok(trimDry.freedBytes > 0, "freedBytes が無い: " + trimDry.freedBytes);
    assert.deepStrictEqual(trimDry.touchKeys, ["sp_diag_logs_v1"], "触るキーが想定と違う");
    assert.strictEqual(trimDry.bucketKeysTouched, 0);
    assert.ok(
      trimDry.notes.some((n) => String(n).indexOf("dry-run（書き込みゼロ）") >= 0),
      JSON.stringify(trimDry.notes)
    );
    assert.strictEqual(logsAfterDry, 40, "dry-run で storage を書き換えた");
  });

  await test("60. apply:true は新しい末尾だけ残す。訳（sp_cache_r*）は無傷", () => {
    assert.strictEqual(trimApply.applied, true);
    assert.strictEqual(store.sp_diag_logs_v1.logs.length, 10);
    assert.strictEqual(store.sp_diag_logs_v1.logs[9].currentTime, 39, "新しい方を残していない");
    assert.strictEqual(store.sp_diag_logs_v1.logs[0].currentTime, 30, "末尾 10 件でない");
    assert.strictEqual(bucketsAfter, bucketsBefore, "訳キーの数が変わった");
    assert.strictEqual(trimApply.bucketKeysTouched, 0);
    assert.ok(
      trimApply.notes.some((n) => String(n).indexOf("訳（sp_cache_r*）は未変更") >= 0),
      JSON.stringify(trimApply.notes)
    );
  });

  await test("61. 2 回目は間引き不要（冪等）。dry-run でも書き込まない", () => {
    assert.strictEqual(trimAgain.removedEntries, 0, "冪等でない: " + trimAgain.removedEntries);
    assert.strictEqual(trimAgain.applied, false);
    assert.strictEqual(trimAgain.freedBytes, 0);
    assert.ok(
      trimAgain.notes.some((n) => String(n).indexOf("間引き不要") >= 0),
      JSON.stringify(trimAgain.notes)
    );
  });


  // ---- capture 自己診断（ログ窓の妥当性）----
  store.sp_diag = true;
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: Date.now() - 3000, stage: "model-exclude-summary", emitStage: "model-exclude-summary", detail: "x" },
      { ts: Date.now() - 2000, stage: "models_cooling", emitStage: "models_cooling", detail: "y" }
    ]
  };
  const rFrag = await capture();
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: Date.now() - 400000, stage: "render", emitStage: "render", currentTime: 1,
        shownCueIds: ["old"], translatedFlags: [true], resolveOutcomes: ["hit"],
        keyParts: [["cue", "old", "1", "2", "", "0"]]
      }
    ]
  };
  const rStale = await capture();
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: Date.now() - 2000, stage: "render", emitStage: "render", currentTime: 5,
        shownCueIds: ["now"], translatedFlags: [true], resolveOutcomes: ["hit"],
        keyParts: [["cue", "now", "5", "6", "", "0"]]
      },
      { ts: Date.now() - 1000, stage: "batch-send", emitStage: "batch-send", cueCount: 3 },
      { ts: Date.now() - 900, stage: "cache-token", emitStage: "cache-token", cacheToken: "gemini-3.1-flash-lite" }
    ]
  };
  const rGood = await capture();
  store.sp_diag_logs_v1 = {
    logs: [
      { ts: Date.now() - 1500, stage: "batch-send", emitStage: "batch-send", cueCount: 4 },
      { ts: Date.now() - 1200, stage: "cache-token", emitStage: "cache-token", cacheToken: "gemini-3.1-flash-lite" }
    ]
  };
  const rShort = await capture();
  store.sp_diag = false;
  const rOff = await capture();
  store.sp_diag = true;

  await test("62. content 系のログが全て無い窓は content_silent として警告する", () => {
    const f = rFrag.diagFreshness;
    assert.ok(f, "diagFreshness が無い");
    assert.strictEqual(f.suspect, "content_silent", JSON.stringify(f));
    assert.deepStrictEqual(f.contentStagesPresent, []);
    assert.strictEqual(f.contentStagesMissing.length, 4, JSON.stringify(f.contentStagesMissing));
    assert.strictEqual(f.renderEntries, 0);
    assert.ok(f.logCount >= 2, "SW 側のログが見えていない: " + f.logCount);
    assert.ok(
      rFrag.notes.some((n) => String(n).indexOf("拡張再読込後にページを reload") >= 0),
      JSON.stringify(rFrag.notes)
    );
    const line = rFrag.reportText.split("\n").find((l) => l.indexOf("DIAG") === 0) || "";
    assert.ok(line.indexOf("content_silent") >= 0, line.slice(0, 180));
  });

  await test("63. render が 120 秒より古い窓は render_stale", () => {
    assert.strictEqual(rStale.diagFreshness.suspect, "render_stale", JSON.stringify(rStale.diagFreshness));
    assert.ok(rStale.diagFreshness.lastRenderAgeSec > 120, String(rStale.diagFreshness.lastRenderAgeSec));
    assert.deepStrictEqual(rStale.diagFreshness.contentStagesPresent, ["render"]);
    assert.ok(
      rStale.notes.some((n) => String(n).indexOf("字幕が出ている瞬間に capture") >= 0),
      JSON.stringify(rStale.notes)
    );
  });

  await test("64. 正常な窓では suspect=null。sp_diag OFF なら diag_off", () => {
    assert.strictEqual(rGood.diagFreshness.suspect, null, JSON.stringify(rGood.diagFreshness));
    assert.ok(rGood.diagFreshness.contentStagesPresent.length >= 3, JSON.stringify(rGood.diagFreshness));
    assert.strictEqual(rGood.diagFreshness.newestAgeSec, 1, String(rGood.diagFreshness.newestAgeSec));
    assert.strictEqual(rOff.diagFreshness.suspect, "diag_off", JSON.stringify(rOff.diagFreshness));
    assert.strictEqual(rOff.diagFreshness.diagEnabled, false);
    /** render だけ無く、content 系が他の stage で立っている短窓 → log_window_short */
    assert.strictEqual(rShort.diagFreshness.suspect, "log_window_short", JSON.stringify(rShort.diagFreshness));
    assert.deepStrictEqual(rShort.diagFreshness.contentStagesPresent, ["batch-send", "cache-token"]);
    assert.strictEqual(rShort.diagFreshness.renderEntries, 0);
  });

  // ---- ④ の which-gate（following の単方向条件が脱落原因か）----
  const gateKey = "sp_cache_r11_" + encodeURIComponent("/ep/gate") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  const mkFp = (target, priors, followings) =>
    "ctxp1:" + target + ":" + priors.map((p) => p + ":prior").join("|") +
    (followings.length ? "|" + followings.map((f) => f + ":following").join("|") : "");
  const storedLineDP = ["cue", "gate1", "40", "42", "Stan", "0", "ctxfp",
    mkFp("gate1", ["pA", "pB"], ["f1", "f2"])].join(SEP);
  const baseLineDP = ["cue", "gate1", "40", "42", "Stan", "0"].join(SEP);
  const dispPartsDP = ["cue", "gate1", "40", "42", "Stan", "0", "ctxfp",
    mkFp("gate1", ["pA", "pB"], ["f1"])];

  store.sp_diag_logs_v1 = {
    logs: Array.from({ length: 3 }, (unused, i) => ({
      ts: Date.now() - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 41 + i * 0.2,
      shownCueIds: ["gate1"], translatedFlags: [false], resolveOutcomes: ["miss"], keyParts: [dispPartsDP]
    }))
  };
  store[gateKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-3.1-flash-lite",
    lines: {
      [storedLineDP]: { trans: "訳G", orig: "Line G" },
      [baseLineDP]: { trans: "訳G", orig: "Line G", contextFingerprint: "", aliasOfFp: mkFp("gate1", ["pA", "pB"], ["f1", "f2"]) }
    }
  };
  const rGate = await capture();

  // ② stored ⊑ display のケースは ④ を通る（現行規則で救える）＝誤警告を出さない
  const dispPartsSP = ["cue", "gate1", "40", "42", "Stan", "0", "ctxfp",
    mkFp("gate1", ["pA", "pB"], ["f1", "f2"])];
  store.sp_diag_logs_v1 = {
    logs: Array.from({ length: 3 }, (unused, i) => ({
      ts: Date.now() - (3 - i) * 1000, stage: "render", emitStage: "render", currentTime: 41 + i * 0.2,
      shownCueIds: ["gate1"], translatedFlags: [false], resolveOutcomes: ["miss"], keyParts: [dispPartsSP]
    }))
  };
  store[gateKey].lines = {
    [["cue", "gate1", "40", "42", "Stan", "0", "ctxfp",
      mkFp("gate1", ["pA", "pB"], ["f1"])].join(SEP)]: { trans: "訳G", orig: "Line G" },
    [baseLineDP]: { trans: "訳G", orig: "Line G", contextFingerprint: "", aliasOfFp: "x" }
  };
  const rGateOk = await capture();

  await test("65. following が display ⊑ stored なら ④ で落ちる（A案で救える候補）", () => {
    const d = rGate.keyDiff.find((x) => x.cueId === "gate1");
    assert.ok(d, "gate1 が keyDiff に無い（stuck 化していない？）");
    assert.strictEqual(d.cause, "ctxfp_only", JSON.stringify(d));
    assert.strictEqual(d.followingRelation, "display_prefix", JSON.stringify(d));
    assert.strictEqual(d.driftBlockedByFollowing, true);
    assert.strictEqual(d.hasBaseVariant, true);
    assert.strictEqual(d.priorRatio, 1);
    assert.strictEqual(rGate.keyDiffSummary.driftBlockedByFollowing, 1, JSON.stringify(rGate.keyDiffSummary));
    assert.strictEqual(rGate.keyDiffSummary.followingCounts.display_prefix, 1, JSON.stringify(rGate.keyDiffSummary.followingCounts));
    assert.ok(
      rGate.notes.some((n) => String(n).indexOf("A案で救える候補") >= 0),
      JSON.stringify(rGate.notes)
    );
  });

  await test("66. following が stored ⊑ display なら ④ は通る（誤警告を出さない）", () => {
    const d = rGateOk.keyDiff.find((x) => x.cueId === "gate1");
    assert.ok(d, "gate2 群が keyDiff に無い");
    assert.strictEqual(d.followingRelation, "stored_prefix", JSON.stringify(d));
    assert.strictEqual(d.driftBlockedByFollowing, false);
    assert.strictEqual(rGateOk.keyDiffSummary.driftBlockedByFollowing, 0, JSON.stringify(rGateOk.keyDiffSummary));
    assert.ok(
      !rGateOk.notes.some((n) => String(n).indexOf("A案で救える候補") >= 0),
      "現行規則で救えるケースに警告が出た: " + JSON.stringify(rGateOk.notes)
    );
  });




  // ---- notes の誤誘導修正（render が流れていれば content は生存）----
  const liveNoteKey = "sp_cache_r11_" + encodeURIComponent("/ep/live") + "_gemini_" +
    encodeURIComponent("gemini-3.1-flash-lite") + "_kotera_ctx1";
  store.sp_diag = true;
  store[liveNoteKey] = {
    __format: "cue_v2", __revision: 11, __engine: "gemini", __model: "gemini-3.1-flash-lite",
    lines: {
      ["cue" + SEP + "m1" + SEP + "1" + SEP + "2" + SEP + "Stan" + SEP + "0"]: { trans: "訳M", orig: "Line M" },
      ["cue" + SEP + "m1" + SEP + "1" + SEP + "2" + SEP + "Stan" + SEP + "0" + SEP + "ctxfp" + SEP + mkFp("m1", ["pA"], ["f1"])]: { trans: "訳M", orig: "Line M" }
    }
  };
  store.sp_diag_logs_v1 = {
    logs: [{
      ts: Date.now() - 2000, stage: "render", emitStage: "render", currentTime: 1.5,
      shownCueIds: ["m1"], translatedFlags: [true], resolveOutcomes: ["hit"],
      keyParts: [["cue", "m1", "1", "2", "Stan", "0", "ctxfp", mkFp("m1", ["pA"], ["f1"])]]
    }]
  };
  const rLive = await capture();

  await test("67. render が流れている窓は『content は生存』で出す（旧文言の誤誘導を廃止）", () => {
    assert.strictEqual(rLive.diagFreshness.suspect, null, JSON.stringify(rLive.diagFreshness));
    assert.strictEqual(rLive.diagFreshness.renderEntries, 1);
    assert.ok(
      rLive.notes.some((n) => String(n).indexOf("content は生存") >= 0),
      JSON.stringify(rLive.notes)
    );
    assert.ok(
      !rLive.notes.some((n) => String(n).indexOf("content.js が古い可能性") >= 0),
      "旧文言が残っている: " + JSON.stringify(rLive.notes)
    );
    assert.ok(rLive.cueIdMultiKeySameBucket >= 1, "多重 lineKey が計上されていない");
    assert.ok(
      rLive.notes.some((n) => String(n).indexOf("cache-fp-prune 0 件は**概ね想定どおり**") >= 0),
      "prune 0 件の note が旧来の疑い表現のまま: " + JSON.stringify(rLive.notes)
    );
  });

  await test("68. content 系が全て無い窓だけが『ページ reload 未実施』を言う", () => {
    assert.ok(
      rFrag.notes.some((n) => String(n).indexOf("live 桶を特定できません（cache-token / batch-send / render が全て無し）") >= 0),
      JSON.stringify(rFrag.notes)
    );
    assert.ok(rFrag.notes.some((n) => String(n).indexOf("拡張再読込後にページを reload") >= 0));
  });


  // ---- 救済側の集計（cache_key_moved が 0 になった確認）----
  store.sp_diag = true;
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 6000, stage: "cache-save-recovered", emitStage: "cache-save-recovered",
        phase: "pre", key: "sp_cache_r11_a_gemini_m1_kotera_ctx1",
        liveKey: "sp_cache_r11_a_gemini_m2_kotera_ctx1",
        saveModel: "m1", liveModel: "m2", entries: 613
      },
      {
        ts: T0 - 5000, stage: "cache-save-recovered", emitStage: "cache-save-recovered",
        phase: "post", key: "sp_cache_r11_b_gemini_m1_kotera_ctx1", entries: 20
      }
    ]
  };
  const rRec = await capture();
  store.sp_diag_logs_v1 = {
    logs: [
      {
        ts: T0 - 4000, stage: "cache-save-skipped-stale-session",
        emitStage: "cache-save-skipped-stale-session",
        phase: "pre", reason: "cache_key_moved", key: "sp_cache_r11_c_gemini_m1_kotera_ctx1",
        droppedEntries: 613
      }
    ]
  };
  const rOldCode = await capture();

  await test("69. 救済集計と『cache_key_moved＝content.js 未更新』の判別が出る", () => {
    assert.strictEqual(rRec.cacheSaveRecovered.events, 2, JSON.stringify(rRec.cacheSaveRecovered));
    assert.strictEqual(rRec.cacheSaveRecovered.pre, 1);
    assert.strictEqual(rRec.cacheSaveRecovered.post, 1);
    assert.strictEqual(rRec.cacheSaveRecovered.savedEntries, 633);
    assert.ok(
      rRec.notes.some((n) => String(n).indexOf("旧桶へ保存して救済: 2 回 / 633 行") >= 0),
      JSON.stringify(rRec.notes)
    );
    // 旧 code ではまだ捨てている、という確定証拠が出る
    assert.strictEqual(rOldCode.cacheSaveSkipped.reasons.cache_key_moved, 1, JSON.stringify(rOldCode.cacheSaveSkipped));
    assert.ok(
      rOldCode.notes.some((n) => String(n).indexOf("content.js が本修正前") >= 0),
      JSON.stringify(rOldCode.notes)
    );
    assert.strictEqual(rOldCode.cacheSaveRecovered.events, 0);
  });


    // ---- リング占有（render 肥大で他 stage が追放される）申告 ----
  const many = [];
  for (let i = 0; i < 1500; i++) {
    many.push({
      ts: Date.now() - (1500 - i) * 5,
      stage: i < 1470 ? "render" : "batch-send",
      emitStage: i < 1470 ? "render" : "batch-send",
      currentTime: 10 + i * 0.01,
      shownCueIds: ["r" + i],
      translatedFlags: [true],
      resolveOutcomes: ["hit"],
      keyParts: [["cue", "r" + i, "1", "2", "", "0"]]
    });
  }
  store.sp_diag = true;
  store.sp_diag_logs_v1 = { logs: many };
  const rRing = await capture();

  await test("70. render がリングを占有中は『未発火ではなく追放』を申告する", () => {
    assert.strictEqual(rRing.diagFreshness.logCount, 1500);
    assert.ok(rRing.diagFreshness.renderSharePct > 97 && rRing.diagFreshness.renderSharePct <= 100,
      "renderSharePct 不正: " + rRing.diagFreshness.renderSharePct);
    assert.strictEqual(rRing.diagFreshness.evictionRisk, "high", JSON.stringify(rRing.diagFreshness));
    assert.ok(
      rRing.notes.some((n) => String(n).indexOf("押し出された可能性") >= 0),
      JSON.stringify(rRing.notes.slice(-4))
    );
    assert.ok(
      rRing.notes.some((n) => String(n).indexOf("LOAD` 空を『復経ゼロ』と読まない") >= 0),
      "読み違え防止の文言が無い"
    );
    // 短窓では high にならない（誤発火なし）
    assert.strictEqual(rGood.diagFreshness.evictionRisk, "low", JSON.stringify(rGood.diagFreshness));
  });


    // 境界: リングが満杯でも render 占有率が8割以下なら high にしない（誤申告の防止）
  const mixed = [];
  for (let i = 0; i < 1500; i++) {
    const isRender = i % 10 < 6; // 60%
    mixed.push({
      ts: Date.now() - (1500 - i) * 5,
      stage: isRender ? "render" : "batch-accept",
      emitStage: isRender ? "render" : "batch-accept",
      currentTime: 10 + i * 0.01,
      shownCueIds: isRender ? ["m" + i] : undefined,
      translatedFlags: isRender ? [true] : undefined,
      resolveOutcomes: isRender ? ["hit"] : undefined,
      keyParts: isRender ? [["cue", "m" + i, "1", "2", "", "0"]] : undefined,
      acceptKey: isRender ? undefined : "a" + i
    });
  }
  store.sp_diag = true;
  store.sp_diag_logs_v1 = { logs: mixed };
  const rMixed = await capture();

  await test("71. リング満杯でも render 6割なら evictionRisk=low（誤申告しない）", () => {
    assert.strictEqual(rMixed.diagFreshness.logCount, 1500);
    assert.ok(rMixed.diagFreshness.renderSharePct > 55 && rMixed.diagFreshness.renderSharePct < 65,
      "renderSharePct 不正: " + rMixed.diagFreshness.renderSharePct);
    assert.strictEqual(rMixed.diagFreshness.evictionRisk, "low", JSON.stringify(rMixed.diagFreshness));
    assert.ok(
      !rMixed.notes.some((n) => String(n).indexOf("押し出された可能性") >= 0),
      "low のくせに追放警告が出た: " + JSON.stringify(rMixed.notes.slice(-3))
    );
  });


    // 実測⑪ の形（300件中281件が render／最後の render は 155 秒前）を再現して誤判定を固定する
  const stale300 = [];
  for (let i = 0; i < 300; i++) {
    const isRender = i < 281;
    stale300.push({
      ts: Date.now() - 155000 - (300 - i) * 100,
      stage: isRender ? "render" : "batch-send",
      emitStage: isRender ? "render" : "batch-send",
      currentTime: 300 + i * 0.01,
      shownCueIds: isRender ? ["s" + i] : undefined,
      translatedFlags: isRender ? [true] : undefined,
      resolveOutcomes: isRender ? ["hit"] : undefined,
      keyParts: isRender ? [["cue", "s" + i, "1", "2", "", "0"]] : undefined,
      cueCount: isRender ? undefined : 20
    });
  }
  store.sp_diag = true;
  store.sp_diag_logs_v1 = { logs: stale300 };
  const rStale300 = await capture();

  await test("72. 上限未满でも render 占有は high（実測⑪の偽 low を再現させない）", () => {
    assert.strictEqual(rStale300.diagFreshness.logCount, 300);
    assert.strictEqual(rStale300.diagFreshness.renderSharePct, 93.7, JSON.stringify(rStale300.diagFreshness));
    assert.strictEqual(rStale300.diagFreshness.evictionRisk, "high",
      "占有しているのに low（旧式は 1500 張付を要求して誤判定した）: " + JSON.stringify(rStale300.diagFreshness));
    assert.ok(
      rStale300.notes.some((n) => String(n).indexOf("件のうち render が 93.7% を占有") >= 0),
      JSON.stringify(rStale300.notes.slice(-3))
    );
    /** suspect（render_stale）と evictionRisk は独立して立つ */
    assert.strictEqual(rStale300.diagFreshness.suspect, "render_stale");
    assert.strictEqual(rStale300.diagFreshness.lastRenderAgeSec >= 120, true);
  });


    // 実測⑫ の形（484件 / 625秒 / render 80.6%）＝間引き後は「追放」ではなく「未発火」
  const live12 = [];
  for (let i = 0; i < 484; i++) {
    const isRender = i < 390;
    live12.push({
      ts: Date.now() - (484 - i) * 1292, // 約 625 秒にわたって分布
      stage: isRender ? "render" : "batch-send",
      emitStage: isRender ? "render" : "batch-send",
      currentTime: 1000 + i,
      shownCueIds: isRender ? ["live" + i] : undefined,
      translatedFlags: isRender ? [true] : undefined,
      resolveOutcomes: isRender ? ["hit"] : undefined,
      keyParts: isRender ? [["cue", "live" + i, "1", "2", "", "0"]] : undefined,
      cueCount: isRender ? undefined : 20
    });
  }
  store.sp_diag = true;
  store.sp_diag_logs_v1 = { logs: live12, meta: { maxEntries: 1500 } };
  const rThrottled = await capture();

  await test("73. 間引き後は watch（占有だが追放なし）。欠落 stage は not-emitted", () => {
    const f = rThrottled.diagFreshness;
    assert.ok(f.coverageSec > 500, "coverageSec 不正: " + f.coverageSec);
    assert.ok(f.eventsPerSec > 0.5 && f.eventsPerSec < 1.5, "eventsPerSec 不正: " + f.eventsPerSec);
    assert.strictEqual(f.renderSharePct, 80.6, JSON.stringify(f));
    assert.strictEqual(f.evictionRisk, "watch", "追放していないのに " + f.evictionRisk);
    assert.strictEqual(f.stageGaps["batch-accept"], "not-emitted-in-window", JSON.stringify(f.stageGaps));
    assert.strictEqual(f.stageGaps["cache-token"], "not-emitted-in-window", JSON.stringify(f.stageGaps));
    assert.ok(
      rThrottled.notes.some((n) => String(n).indexOf("追放は起きていない") >= 0),
      JSON.stringify(rThrottled.notes.slice(-3))
    );
  });


  // ---- ケース24: F3 除窗外観（live 判定を使い、期限切れ・eligible 外は excludedStale へ回す） ----
  const EX_ID = "gemini-3.5-flash-lite";
  const EX_LIVE = Date.now() + 60000;
  bg.setGeminiRuntimeForTests({
    activeModelId: null,
    excludedUntil: { [EX_ID]: EX_LIVE },
    unavailableModels: {},
    geminiHalt: { active: false, reason: null, since: null, detail: null },
    listCache: { at: Date.now(), availableIds: [EX_ID, "gemini-flash-lite-latest"], apiVersion: "v1beta" }
  });
  store.sp_gemini_runtime_v1 = {
    activeModelId: null,
    // 永続 Object 側は「有効 1 + 期限切れ 1 + eligible 外 1」＝⑲の実機と同じ形
    excludedUntil: {
      [EX_ID]: EX_LIVE,
      "gemini-flash-lite-latest": Date.now() - 60000,
      "gemini-3.8-flash-lite-tts": Date.now() - 120000
    },
    excludedMeta: {},
    unavailableModels: {},
    geminiHalt: { active: false },
    sendPauseUntil: 0,
    listCache: { at: Date.now(), availableIds: [EX_ID, "gemini-flash-lite-latest"], apiVersion: "v1beta" }
  };
  store.sp_diag_logs_v1 = {
    logs: [{ ts: T0 - 1000, stage: "render", emitStage: "render", currentTime: 10, shownCueIds: ["cueA"], resolveOutcomes: ["hit"] }]
  };
  const rExcl = await capture();

  await test("74. excluded は live の有効除外だけ出し、期限切れと eligible 外は excludedStale に回す", () => {
    assert.ok(
      Array.isArray(rExcl.runtime.transientExclusions),
      "transientExclusions が配列でない: " + JSON.stringify(rExcl.runtime.transientExclusions)
    );
    assert.deepStrictEqual(rExcl.runtime.excluded, [EX_ID], JSON.stringify(rExcl.runtime.excluded));
    assert.ok(rExcl.runtime.excludedStale.indexOf("gemini-flash-lite-latest") >= 0, "期限切れが stale に無い");
    assert.ok(rExcl.runtime.excludedStale.indexOf("gemini-3.8-flash-lite-tts") >= 0, "eligible 外が stale に無い");
    assert.strictEqual(rExcl.runtime.excludedStale.length, 2, JSON.stringify(rExcl.runtime.excludedStale));
    assert.strictEqual(rExcl.runtime.recoveryEtaMin, 1, "recoveryEtaMin=" + rExcl.runtime.recoveryEtaMin);
  });

  // ---- ケース25: 全候補が解除済み（⑲の実機状態）なら excluded は空・recoveryEtaMin は 0 ----
  bg.setGeminiRuntimeForTests({
    activeModelId: null,
    excludedUntil: {},
    unavailableModels: {},
    geminiHalt: { active: false, reason: null, since: null, detail: null },
    listCache: { at: Date.now(), availableIds: [EX_ID, "gemini-flash-lite-latest"], apiVersion: "v1beta" }
  });
  const rExcl2 = await capture();

  await test("75. 解除済みなら excluded=[]・recoveryEtaMin=0（『除外中』の誤読を構造的に消す）", () => {
    assert.deepStrictEqual(rExcl2.runtime.excluded, [], JSON.stringify(rExcl2.runtime.excluded));
    assert.strictEqual(rExcl2.runtime.recoveryEtaMin, 0, "recoveryEtaMin=" + rExcl2.runtime.recoveryEtaMin);
    assert.strictEqual(rExcl2.runtime.excludedStale.length, 3, JSON.stringify(rExcl2.runtime.excludedStale));
  });

  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});