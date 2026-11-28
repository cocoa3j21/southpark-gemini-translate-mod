/**
 * 一覧 API から自動取得した新 Lite（例: gemini-3.1-flash-lite）が候補になることの検証。
 * 静的 allowlist をゲートに使うと reevaluateHaltAndPick が listCache.availableIds を
 * 3 ID だけに絞り、直後に未知 Lite を永久消去していた（＝「3.1 が取れない」の実原因）。
 * ゲートは Lite 判定に統一し、静的リストは優先順と無料枠確認メモの役割に留める。
 */
const assert = require("assert");

const sel = require("../gemini_model_selector.js");

const KNOWN = sel.candidateIdsInOrder();
const NEW_LITE = "gemini-3.1-flash-lite";
const NON_LITE = "gemini-3.1-flash";
const LATER = Date.now() + 3600000;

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

function apiList(ids, opts = {}) {
  return ids.map((id) => ({
    name: `models/${id}`,
    supportedGenerationMethods: opts.noGenerate && id === NON_LITE
      ? ["countTokens"]
      : ["generateContent", "countTokens"]
  }));
}

console.log("=== Gemini auto-discovered Lite (一覧由来の新 Lite 候補化) ===\n");

test("0. 前提: 静的リストは Lite 3 ID（既定は gemini-flash-lite-latest）", () => {
  assert.strictEqual(KNOWN.length, 3);
  assert.strictEqual(KNOWN[0], "gemini-flash-lite-latest");
  assert.ok(KNOWN.every((id) => sel.isLiteCandidateId(id)));
});

test("1. intersectLiteWithApiModels は既知順→未知 Lite を末尾に継ぐ", () => {
  const out = sel.intersectLiteWithApiModels(apiList([...KNOWN, NEW_LITE, NON_LITE]));
  assert.deepStrictEqual(out, [...KNOWN, NEW_LITE], `out=${JSON.stringify(out)}`);
  assert.ok(!out.includes(NON_LITE), "非 Lite が候補に入っている");
});

test("2. reevaluateHaltAndPick が listCache から未知 Lite を消さない（本命回帰）", () => {
  const rt = sel.createGeminiModelRuntime({
    geminiHalt: { active: true, reason: "no_eligible_model", detail: "eligible_empty" },
    listCache: { availableIds: [], at: 1 }
  });
  const picked = sel.reevaluateHaltAndPick(rt, [...KNOWN, NEW_LITE], Date.now());
  assert.strictEqual(picked, KNOWN[0], `picked=${picked}`);
  assert.ok(
    rt.listCache.availableIds.includes(NEW_LITE),
    "一覧由来の新 Lite が cache から消えた（allowlist ゲートの残骸）"
  );
});

test("3. 既知3件が全て除外されたら新 Lite が選ばれる", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: [...KNOWN, NEW_LITE], at: 1 }
  });
  for (const id of KNOWN) sel.excludeModel(rt, id, now + 3600000, "daily_quota");
  const picked = sel.pickFirstUsableCandidate(rt, [...KNOWN, NEW_LITE], now);
  assert.strictEqual(picked, NEW_LITE, `picked=${picked}`);
  assert.strictEqual(sel.getActiveModelId(rt, now), NEW_LITE, "getActiveModelId が新 Lite を選ばない");
});

test("4. active が新 Lite でも getActiveModelId が維持する", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: [...KNOWN, NEW_LITE], at: 1 },
    activeModelId: NEW_LITE
  });
  assert.strictEqual(sel.getActiveModelId(rt, now), NEW_LITE);
});

test("5. 非 Lite は一覧に出て active でも使わない", () => {
  const now = Date.now();
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: [...KNOWN, NON_LITE], at: 1 },
    activeModelId: NON_LITE
  });
  sel.sanitizeRuntimeModels(rt);
  assert.strictEqual(rt.activeModelId, null, "非 Lite active が残った");
  const eligible = sel.getEligibleIdsFromRuntime(rt);
  assert.ok(!eligible.includes(NON_LITE), "非 Lite が eligible に入っている");
  assert.ok(KNOWN.includes(sel.getActiveModelId(rt, now)));
});

test("6. 一覧に Lite が1つも無いとき候補は空（ halt 用の空集合 ）", () => {
  const out = sel.intersectLiteWithApiModels(apiList([NON_LITE, "gemini-2.5-pro"]));
  assert.deepStrictEqual(out, []);
});

test("7. buildModelAttemptOrder は新 Lite を試行順に含む", () => {
  const rt = sel.createGeminiModelRuntime({
    listCache: { availableIds: [...KNOWN, NEW_LITE], at: 1 }
  });
  const order = sel.buildModelAttemptOrder(rt, {});
  assert.ok(order.includes(NEW_LITE), `order=${JSON.stringify(order)}`);
  assert.ok(!order.includes(NON_LITE));
});

// content.js 側ゲート（applyGeminiRuntimeFromStorage）の回帰
global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true })
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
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
global.location = { pathname: "/ep/lite-auto" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

test("8. content: 保存済み active が新 Lite なら送信モデルに採用する", () => {
  content._resetState();
  content.applyGeminiRuntimeFromStorage({
    activeModelId: NEW_LITE,
    geminiHalt: { active: false }
  });
  assert.strictEqual(content.getGeminiModelForRequest(), NEW_LITE);
  assert.strictEqual(content.getRequestModelNameForEngine(), NEW_LITE);
});

test("9. content: 保存済み active が非 Lite なら既定 Lite へ戻す", () => {
  content._resetState();
  content.applyGeminiRuntimeFromStorage({
    activeModelId: NON_LITE,
    geminiHalt: { active: false }
  });
  const used = content.getGeminiModelForRequest();
  assert.ok(KNOWN.includes(used), `used=${used}`);
  assert.ok(sel.isLiteCandidateId(used), "非 Lite が送信に使われた");
});

test("10. 別モダリティ専用の Lite 派生を候補から除外する", () => {
  for (const bad of [
    "gemini-3.8-flash-lite-tts",
    "gemini-3.1-flash-lite-image",
    "gemini-2.5-flash-lite-audio",
    "gemini-2.0-flash-lite-embedding"
  ]) {
    assert.strictEqual(sel.isLiteCandidateId(bad), false, bad + " が候補になっている");
    assert.strictEqual(sel.isNonTranslationLiteVariant(bad), true, bad + " の判定不正");
  }
  for (const ok of ["gemini-flash-lite-latest", "gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite"]) {
    assert.strictEqual(sel.isLiteCandidateId(ok), true, ok + " が誤除外された");
  }
});

test("11. 一覧 API が generateContent を付けても別モダリティは候補化しない", () => {
  const ids = [...KNOWN, NEW_LITE, "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-lite-image"];
  const out = sel.intersectLiteWithApiModels(apiList(ids));
  assert.deepStrictEqual(out, [...KNOWN, NEW_LITE], `out=${JSON.stringify(out)}`);
  const picked = sel.pickFirstUsableCandidate(
    sel.createGeminiModelRuntime({ listCache: { availableIds: out, at: 1 } }),
    out,
    Date.now()
  );
  assert.ok(!String(picked).endsWith("-tts"), "TTS が選ばれた: " + picked);
});

test("12. 別モダリティだけの一覧では候補ゼロ（空なら静的リストへフォールバック）", () => {
  const out = sel.intersectLiteWithApiModels(apiList(["gemini-3.8-flash-lite-tts", "gemini-3.1-flash-lite-image"]));
  assert.deepStrictEqual(out, []);
  const rt = sel.createGeminiModelRuntime({ listCache: { availableIds: out, at: 1 } });
  // 空集合の場合 pickFirstUsableCandidate は静的候補へフォールバックする（既存仕様）。
  // いずれにせよ別モダリティが選ばれることはない。
  const picked = sel.pickFirstUsableCandidate(rt, out, Date.now());
  assert.ok(!picked || !String(picked).endsWith("-tts"), "TTS が選ばれた: " + picked);
  assert.ok(!picked || !String(picked).endsWith("-image"), "image が選ばれた: " + picked);
  assert.ok(!picked || KNOWN.includes(picked), "静的候補外の選択: " + picked);
  assert.strictEqual(sel.getEligibleIdsFromRuntime(rt).length, 0, "eligible が空でない");
});

async function case10() {
  const seenModels = [];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: [...KNOWN, NEW_LITE].map((id) => ({
            name: `models/${id}`,
            supportedGenerationMethods: ["generateContent"]
          }))
        })
      };
    }
    if (u.includes("generateContent")) {
      const m = u.match(/models\/([^:]+):generateContent/);
      const model = m ? m[1] : "";
      seenModels.push(model);
      if (model !== NEW_LITE) {
        return {
          ok: false,
          status: 503,
          headers: { get: () => null },
          async text() {
            return JSON.stringify({ error: { status: "UNAVAILABLE", message: "high demand" } });
          }
        };
      }
      return {
        ok: true,
        async json() {
          return {
            candidates: [{ content: { parts: [{ text: '[{"requestId":"r0_i0_0_0_0","text":"訳"}]' }] } }]
          };
        }
      };
    }
    throw new Error(`unexpected ${u}`);
  };

  const bg = require("../background.js");
  bg.setGeminiRuntimeForTests({
    listCache: { availableIds: [...KNOWN, NEW_LITE], at: 1 }
  });

  const meta = [{ requestId: "r0_i0_0_0_0", text: "Hi", cueId: "c1" }];
  const res = await bg.executeGeminiCallWithAdaptiveModel(
    ["Hi"], "fake", "sys", meta, false, true, null, null, {}
  );
  assert.ok(seenModels.includes(NEW_LITE), `新 Lite が試行されていない: ${JSON.stringify(seenModels)}`);
  assert.strictEqual(res.usedModel, NEW_LITE, `usedModel=${res.usedModel}`);
}

(async () => {
  try {
    await case10();
    passed++;
    console.log("  [PASS] 13. bg: 既知3件が503でも、末尾の新 Lite まで試行して成功する");
  } catch (e) {
    console.error("  [FAIL] 13. bg: 既知3件が503でも、末尾の新 Lite まで試行して成功する", e);
    process.exit(1);
  }
  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})();
