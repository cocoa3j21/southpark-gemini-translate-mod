/**
 * 503(server_error) の一時除外・別モデル切替・halt 回避・再試行待ちジッター（オフライン）
 */
const assert = require("assert");

global.chrome = {
  runtime: { id: "t", onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const sel = require("../gemini_model_selector.js");
const pace = require("../gemini_send_pace.js");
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

console.log("=== Gemini server_error (503) switch ===\n");

test("1. 503 は switchable かつ一時除外対象", () => {
  const cls = sel.classifyGeminiHttpError(
    503,
    '{"error":{"status":"UNAVAILABLE","message":"This model is currently experiencing high demand"}}'
  );
  assert.strictEqual(cls.kind, "server_error");
  assert.strictEqual(cls.switchable, true);
  assert.strictEqual(cls.excludeModel, true);
  assert.strictEqual(cls.isRetryable, true);
  assert.strictEqual(cls.permanentUnavailable, undefined);
});

test("2. 全候補が server_error で一時除外のみなら halt を掛けない", () => {
  const rt = sel.createGeminiModelRuntime();
  const now = Date.now();
  const IDS = sel.candidateIdsInOrder();
  for (const id of IDS) {
    sel.excludeModel(rt, id, now + 90000, "server_error");
  }
  assert.strictEqual(
    sel.shouldSetHaltWhenNoGeminiCandidate(rt, IDS, now, "server_error"),
    false
  );
});

test("3. 一時除外の期限後は最初の Lite が再選択される（非 Lite には落ちない）", () => {
  const rt = sel.createGeminiModelRuntime({ listCache: { availableIds: sel.candidateIdsInOrder(), at: 1 } });
  const now = Date.now();
  const IDS = sel.candidateIdsInOrder();
  const firstLite = IDS.find(sel.isLiteCandidateId);
  for (const id of IDS) {
    sel.excludeModel(rt, id, now + 90000, "server_error");
  }
  assert.strictEqual(sel.pickFirstUsableCandidate(rt, IDS, now), null);
  const later = now + 90001;
  assert.strictEqual(sel.pickFirstUsableCandidate(rt, IDS, later), firstLite);
  assert.ok(sel.isLiteCandidateId(firstLite), "非 Lite が選ばれた");
});

test("4. 再試行待ちは長め＋ジッター（上限あり）", () => {
  const d0 = pace.delayMsForRetryAttempt(0, null);
  const d1 = pace.delayMsForRetryAttempt(1, null);
  // 基準 3000ms 以上、ジッター上限 1500ms を加味した上限
  assert.ok(d0 >= 3000 && d0 <= 4500, `d0=${d0}`);
  assert.ok(d1 >= 6000 && d1 <= 7500, `d1=${d1}`);
  // 上限 30000 + ジッター 1500 を超えない
  const dBig = pace.delayMsForRetryAttempt(10, null);
  assert.ok(dBig <= 31500, `dBig=${dBig}`);
});

(async () => {
  const IDS = sel.candidateIdsInOrder();
  let httpCount = 0;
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
      httpCount++;
      const m = u.match(/models\/([^:]+):generateContent/);
      if (m) seenModels.push(m[1]);
      // 1回目は 503、2回目以降は成功
      if (httpCount === 1) {
        return {
          ok: false,
          status: 503,
          headers: { get: () => null },
          async text() {
            return JSON.stringify({
              error: {
                status: "UNAVAILABLE",
                message: "This model is currently experiencing high demand"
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

  bg.setGeminiRuntimeForTests({ listCache: { availableIds: IDS, at: 1 } });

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

  // Lite 限定化により、初回送信は allowlist 内の最初の Lite（gemini-3.5-flash-lite）。
  // 503 での切替先は次の Lite。非 Lite（gemini-flash-latest / gemini-2.5-flash）は送信されない。
  const lites = IDS.filter(sel.isLiteCandidateId);
  assert.strictEqual(seenModels[0], lites[0], `初回送信が非 Lite: ${seenModels[0]}`);
  assert.strictEqual(seenModels[1], lites[1], `切替先が非 Lite: ${seenModels[1]}`);
  assert.strictEqual(res.usedModel, lites[1], `usedModel=${res.usedModel}`);
  assert.ok(seenModels.every((m) => sel.isLiteCandidateId(m)),
    "非 Lite へ generateContent した: " + seenModels.join(","));
  assert.ok(!sel.isGeminiHalted(bg.geminiRuntime));
  console.log("  [PASS] 5. 503 で別モデルへ切り替わる");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
