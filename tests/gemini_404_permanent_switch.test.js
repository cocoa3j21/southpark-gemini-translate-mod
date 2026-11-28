/**
 * 404 NOT_FOUND（モデル利用不可）の永久扱い・別モデル切替・再試行抑止（オフライン・モック）
 */
const assert = require("assert");

global.chrome = {
  runtime: { id: "t", onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const sel = require("../gemini_model_selector.js");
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

console.log("=== Gemini 404 permanent switch ===\n");

test("1. 404 NOT_FOUND は model_inaccessible・永久扱い・再試行不可", () => {
  const cls = sel.classifyGeminiHttpError(
    404,
    '{"error":{"code":404,"status":"NOT_FOUND","message":"models/gemini-2.5-flash-lite is no longer available to new users"}}'
  );
  assert.strictEqual(cls.kind, "model_inaccessible");
  assert.strictEqual(cls.switchable, true);
  assert.strictEqual(cls.permanentUnavailable, true);
  assert.strictEqual(cls.isRetryable, false);
});

test("1b. 503 で本文に \"not found\" を含んでも server_error（永久扱いにしない）", () => {
  const cls = sel.classifyGeminiHttpError(
    503,
    '{"error":{"status":"UNAVAILABLE","message":"model not found due to high demand"}}'
  );
  assert.strictEqual(cls.kind, "server_error");
  assert.strictEqual(cls.switchable, true);
  assert.strictEqual(cls.permanentUnavailable, undefined);
  assert.strictEqual(cls.isRetryable, true);
});

test("1c. 404 は従来どおり permanentUnavailable（本文に not found が無くても）", () => {
  const cls = sel.classifyGeminiHttpError(
    404,
    '{"error":{"code":404,"status":"NOT_FOUND","message":"unavailable"}}'
  );
  assert.strictEqual(cls.kind, "model_inaccessible");
  assert.strictEqual(cls.permanentUnavailable, true);
  assert.strictEqual(cls.isRetryable, false);
});

test("2. 許可リストに Lite のみが入り、非 Lite は入らない", () => {
  const ids = sel.candidateIdsInOrder();
  assert.ok(ids.includes("gemini-3.5-flash-lite"));
  assert.ok(ids.every((id) => sel.isLiteCandidateId(id)), "allowlist に非 Lite が混入");
  assert.strictEqual(sel.isAllowlistedModelId("gemini-3.5-flash-lite"), true);
  assert.strictEqual(sel.isAllowlistedModelId("gemini-flash-latest"), false, "非 Lite は許可リストに入らない");
  assert.strictEqual(sel.isAllowlistedModelId("gemini-2.5-flash"), false, "非 Lite は許可リストに入らない");
});

(async () => {
  // 1モデル目が 404、2モデル目で成功するモック
  const IDS = sel.candidateIdsInOrder();
  const seenModels = [];
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/models?")) {
      return {
        ok: true,
        json: async () => ({
          models: IDS.map((id) => ({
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
      if (model === IDS[0]) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          async text() {
            return JSON.stringify({
              error: {
                code: 404,
                status: "NOT_FOUND",
                message: "models/gemini-flash-latest is no longer available to new users"
              }
            });
          }
        };
      }
      return {
        ok: true,
        async json() {
          return {
            candidates: [{
              content: { parts: [{ text: '[{"requestId":"r0_i0_0_0_0","text":"訳"}]' }] }
            }]
          };
        }
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  bg.setGeminiRuntimeForTests({ listCache: { availableIds: IDS.slice(), at: 1 } });

  const meta = [{ requestId: "r0_i0_0_0_0", text: "Hi", cueId: "c1" }];
  const res = await bg.executeGeminiCallWithAdaptiveModel(
    ["Hi"],
    "fake",
    "sys",
    meta,
    false,
    true,
    null,
    null,
    {}
  );

  assert.strictEqual(res.usedModel, IDS[1], `usedModel=${res.usedModel}`);
  assert.deepStrictEqual(seenModels, [IDS[0], IDS[1]]);
  // 404 のモデルは unavailableModels（永久扱い）に入る
  assert.ok(sel.isModelPermanentlyUnavailable(bg.geminiRuntime, IDS[0]));
  assert.strictEqual(bg.geminiRuntime.unavailableModels[IDS[0]].reason, "model_inaccessible");
  console.log("  [PASS] 3. 404 でモデルが永久扱いになり、別モデルへ切り替わる");
  passed++;

  // 404 は content 側で再試行されない（isRetryable=false が応答に載る）
  const err = new Error("(404) model not found");
  err.status = 404;
  err.geminiErrorKind = "model_inaccessible";
  err.isRetryable = false;
  const classified = bg.classifyError(err);
  assert.strictEqual(classified.isRetryable, false);
  assert.strictEqual(classified.geminiErrorKind, "model_inaccessible");
  console.log("  [PASS] 4. 404 は content 側で再試行されない（isRetryable=false）");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
