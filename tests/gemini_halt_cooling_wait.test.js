/**
 * 503 ハルトループの「解除予定まで待つ」化を検証する。
 *
 * 実測（2026-11-28 15:53）: 2 秒で Lite 2 件が 503 → 全候補一時除外 →
 * `set_gemini_halt(no_eligible_model / all_candidates_blocked)` →
 * 「許可リストと一覧の共通候補がありません。字幕翻訳を停止します（原文表示）」。
 * 一覧には 5 件あり、実際は全件が一時除外中（数分後に自動解除）なのに、
 * 停止扱い＋指数バックオフ（60s→300s）の空振りプローブになっていた。
 */
const assert = require("assert");

const sel = require("../gemini_model_selector.js");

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
global.location = { pathname: "/ep/cooling" };
global.getComputedStyle = () => ({ position: "relative" });

const bg = require("../background.js");
const content = require("../content.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

const IDS = sel.candidateIdsInOrder().filter(sel.isLiteCandidateId);
assert.ok(IDS.length >= 2, "Lite 候補が少なすぎる: " + IDS.join(","));

function setupRuntime(patch) {
  bg.setGeminiRuntimeForTests({
    listCache: { availableIds: IDS.slice(), at: 1 },
    ...(patch || {})
  });
  return bg.geminiRuntime;
}

console.log("=== 503 halt: wait until retryAfterMs ===\n");

/* --- A. cooling 判定（bg.evaluateModelsCooling） --- */

test("1. 全 Lite が一時除外中 → cooling=true / 解除予定を返す", () => {
  const now = Date.now();
  const excluded = {};
  for (const id of IDS) excluded[id] = now + 90000;
  setupRuntime({ excludedUntil: excluded });
  const cool = bg.evaluateModelsCooling(now);
  assert.strictEqual(cool.cooling, true);
  assert.ok(cool.retryAfterMs > 60000 && cool.retryAfterMs <= 90000, "retryAfterMs=" + cool.retryAfterMs);
});

test("2. 一部永久除外＋残りが一時除外 → cooling=true（旧実装は false で停止していた）", () => {
  const now = Date.now();
  const excluded = {};
  for (const id of IDS.slice(1)) excluded[id] = now + 120000;
  setupRuntime({
    excludedUntil: excluded,
    unavailableModels: { [IDS[0]]: { reason: "free_tier_limit_zero", since: 1 } }
  });
  const cool = bg.evaluateModelsCooling(now);
  assert.strictEqual(cool.cooling, true, "永久除外が混ざると待機しなくなった");
  assert.ok(cool.retryAfterMs > 90000 && cool.retryAfterMs <= 120000, "retryAfterMs=" + cool.retryAfterMs);
});

test("3. 全候補が永久除外 → 待機対象なし（cooling=false）", () => {
  const unavailable = {};
  for (const id of IDS) unavailable[id] = { reason: "free_tier_limit_zero", since: 1 };
  setupRuntime({ excludedUntil: {}, unavailableModels: unavailable });
  assert.strictEqual(bg.evaluateModelsCooling(Date.now()).cooling, false);
});

test("4. 今すぐ使える候補が 1 つでもある → cooling=false（待機不要）", () => {
  const excluded = {};
  excluded[IDS[0]] = Date.now() + 60000;
  setupRuntime({ excludedUntil: excluded });
  assert.strictEqual(bg.evaluateModelsCooling(Date.now()).cooling, false);
});

/* --- B. halt への待機ヒント記録（selector） --- */

test("5. setGeminiHalt は extra で cooling / retryAfterMs を記録する", () => {
  const rt = sel.createGeminiModelRuntime({ listCache: { availableIds: IDS.slice(), at: 1 } });
  sel.setGeminiHalt(rt, "no_eligible_model", "all_candidates_blocked", { cooling: true, retryAfterMs: 90400.7 });
  assert.strictEqual(rt.geminiHalt.active, true);
  assert.strictEqual(rt.geminiHalt.reason, "no_eligible_model");
  assert.strictEqual(rt.geminiHalt.detail, "all_candidates_blocked");
  assert.strictEqual(rt.geminiHalt.cooling, true);
  assert.strictEqual(rt.geminiHalt.retryAfterMs, 90401, "retryAfterMs が丸めて記録されていない");
});

test("6. 3 引数呼び出し（旧契約）ではヒントを付けない", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "eligible_empty");
  assert.strictEqual(rt.geminiHalt.detail, "eligible_empty");
  assert.strictEqual(rt.geminiHalt.cooling, undefined);
  assert.strictEqual(rt.geminiHalt.retryAfterMs, undefined);
});

test("7. 不正な extra（負値・非数）は記録しない", () => {
  const rt = sel.createGeminiModelRuntime();
  sel.setGeminiHalt(rt, "no_eligible_model", "all_candidates_blocked", { cooling: true, retryAfterMs: -5 });
  assert.strictEqual(rt.geminiHalt.retryAfterMs, undefined);
  sel.setGeminiHalt(rt, "no_eligible_model", "all_candidates_blocked", { cooling: true, retryAfterMs: NaN });
  assert.strictEqual(rt.geminiHalt.retryAfterMs, undefined);
});

/* --- C. 文言（makeNoEligibleGeminiError） --- */

test("8. 全候補一時除外では「待機します」を出す（停止しませんと言わない）", () => {
  const err = bg.makeNoEligibleGeminiError("all_candidates_blocked");
  assert.ok(/待機/.test(err.message), "message=" + err.message);
  assert.ok(!/共通候補がありません/.test(err.message), "旧誤解文言が残っている: " + err.message);
  assert.ok(!/all_candidates_blocked/.test(err.message), "内部コードが文言に漏れている");
  assert.strictEqual(err.geminiErrorKind, "no_eligible_model");
  assert.strictEqual(err.haltDetail, "all_candidates_blocked");
});

test("9. 未知の detail / 既定は従来文言を保つ", () => {
  assert.strictEqual(
    bg.makeNoEligibleGeminiError("some_future_detail").message,
    "some_future_detail",
    "未知 detail の挙動が変わった"
  );
  assert.ok(/停止します（原文表示）/.test(bg.makeNoEligibleGeminiError(null).message));
});

/* --- D. content 側の待機間隔 --- */

function freshContent() {
  content._resetState();
  Object.keys(store).forEach((k) => delete store[k]);
  content.applyStoredSettings({
    engine: "gemini",
    style: "kotera",
    gemini_key: "fake",
    context_translation_enabled: false,
    mask_kenny_mumble: false
  });
  content.switchEpisodeSession("/ep/cooling", "kotera");
  return content._getState();
}

test("10. halt の待機ヒントを userSettings に写す", () => {
  freshContent();
  content.applyGeminiRuntimeFromStorage({
    activeModelId: null,
    geminiHalt: {
      active: true,
      reason: "no_eligible_model",
      detail: "all_candidates_blocked",
      cooling: true,
      retryAfterMs: 90000
    }
  });
  const st = content._getState();
  assert.strictEqual(st.userSettings.gemini_halt_cooling, true);
  assert.strictEqual(st.userSettings.gemini_halt_retry_after_ms, 90000);
});

test("11. 待機ヒント間は 60s〜300s に収まり、ヒントが無ければ null", () => {
  freshContent();
  const probe = (retryAfterMs, cooling) => {
    content.applyGeminiRuntimeFromStorage({
      geminiHalt: {
        active: true,
        reason: "no_eligible_model",
        detail: "all_candidates_blocked",
        cooling: cooling === true,
        retryAfterMs: retryAfterMs
      }
    });
    return content.haltReevalIntervalFromHaltHint();
  };
  assert.strictEqual(probe(90000, true), 90000, "実時間を使わなかった");
  assert.strictEqual(probe(5000, true), content.HALT_REEVAL_BASE_MS, "下限クランプ失效");
  assert.strictEqual(probe(40 * 60 * 1000, true), content.HALT_REEVAL_MAX_MS, "上限クランプ失效");
  assert.strictEqual(probe(90000, false), null, "cooling でないのに間隔を作った");
  assert.strictEqual(probe(null, true), null, "ヒント無しで間隔を作った");
});

test("12. プローブ間隔は指数バックオフではなく解除予定に追従する", () => {
  freshContent();
  content._setState({
    currentVideo: {
      currentTime: 12,
      textTracks: [{ mode: "showing", cues: [{ text: "Hello there.", startTime: 12, endTime: 14 }] }]
    },
    // 同時実行数を塞いで、探针はキューに入るだけにする（実際の送信を試みない）
    activeBatchCount: 1
  });
  content.applyGeminiRuntimeFromStorage({
    geminiHalt: {
      active: true,
      reason: "no_eligible_model",
      detail: "all_candidates_blocked",
      cooling: true,
      retryAfterMs: 137000
    }
  });
  const sent = content.maybeSendHaltReevalProbe();
  assert.strictEqual(sent, true, "プローブを enqueue しなかった");
  const st = content._getState();
  assert.strictEqual(st.haltReevalIntervalMs, 137000, "ヒント間隔を採用していない: " + st.haltReevalIntervalMs);
  assert.ok(st.haltReevalNextAt >= Date.now() + 136000, "次プローブ時刻が解除予定より早い");
  assert.strictEqual(st.batchQueueUrgent.length, 1, "プローブジョブがキューに無い");
  assert.strictEqual(st.batchQueueUrgent[0].isHaltReevalProbe, true);
});

test("13. ヒントが無い場合は従来の指数バックオフ（60s → 120s）、ヒントが来れば実時間へ引き直す", () => {
  freshContent();
  content._setState({
    currentVideo: {
      currentTime: 12,
      textTracks: [{
        mode: "showing",
        cues: [
          { text: "First line.", startTime: 12, endTime: 14 },
          { text: "Second line.", startTime: 15, endTime: 17 },
          { text: "Third line.", startTime: 18, endTime: 20 }
        ]
      }]
    },
    activeBatchCount: 1
  });
  content.applyGeminiRuntimeFromStorage({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "all_candidates_blocked" }
  });
  assert.strictEqual(content.haltReevalIntervalFromHaltHint(), null);
  assert.strictEqual(content.maybeSendHaltReevalProbe(), true);
  assert.strictEqual(content._getState().haltReevalIntervalMs, content.HALT_REEVAL_BASE_MS);

  // バックオフ消化後の 2 回目は倍になる（従来動作の維持）
  content._setState({ haltReevalNextAt: 0, haltReevalInFlight: false });
  assert.strictEqual(content.maybeSendHaltReevalProbe(), true, "1 行目が inFlight で 2 回目が出せない");
  assert.strictEqual(content._getState().haltReevalIntervalMs, content.HALT_REEVAL_BASE_MS * 2);

  // ヒント（解除予定）が得られたら倍増を無視して実時間へ引き直す
  content.applyGeminiRuntimeFromStorage({
    geminiHalt: {
      active: true,
      reason: "no_eligible_model",
      detail: "all_candidates_blocked",
      cooling: true,
      retryAfterMs: 150000
    }
  });
  assert.strictEqual(content.haltReevalIntervalFromHaltHint(), 150000);
  content._setState({ haltReevalNextAt: 0, haltReevalInFlight: false });
  assert.strictEqual(content.maybeSendHaltReevalProbe(), true);
  assert.strictEqual(content._getState().haltReevalIntervalMs, 150000, "ヒントに引き直っていない");
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);

