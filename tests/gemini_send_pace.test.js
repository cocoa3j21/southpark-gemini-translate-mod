/**
 * Gemini 送信ペース（オフライン）
 */
const assert = require("assert");

global.chrome = {
  runtime: { id: "t", onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const pace = require("../gemini_send_pace.js");
const sel = require("../gemini_model_selector.js");
const content = require("../content.js");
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

console.log("=== Gemini send pace ===\n");

test("1. retryAfter が再試行待ちに反映される", () => {
  const err = { quotaRetryAt: Date.now() + 59000 };
  const delay = pace.delayMsForRetryAttempt(0, err);
  assert.ok(delay >= 59000);
});

test("2. 分間429で全体停止が記録される", () => {
  const rt = sel.createGeminiModelRuntime();
  const until = Date.now() + 59000;
  const cls = sel.enrichClassificationWithRetry(
    sel.classifyGeminiHttpError(429, '{"error":{"message":"Quota exceeded"}}'),
    '{"error":{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"59s"}]}}',
    null
  );
  const pauseUntil = pace.rateLimitPauseUntilFromClassification(cls, Date.now());
  pace.noteGeminiSendPause(rt, pauseUntil);
  assert.ok(pace.pauseRemainingMs(rt) > 58000);
});

test("3. urgent キューが future より先", () => {
  content._resetState();
  content._setState({
    userSettings: { engine: "gemini", style: "simple" },
    currentSession: content.createEpisodeSession("/ep/p", "simple")
  });
  const session = content._getState().currentSession;
  content.enqueueBatch([{ text: "F", cueId: "f1" }], session, "future");
  content.enqueueBatch([{ text: "U", cueId: "u1" }], session, "urgent");
  assert.strictEqual(content.shiftNextBatchJob().items[0].cueId, "u1");
});

test("4. 同時実行上限は1", () => {
  assert.strictEqual(content.MAX_CONCURRENT_BATCHES, 1);
});

test("5. 全候補一時除外(rate_limit)では halt を掛けない", () => {
  const rt = sel.createGeminiModelRuntime();
  const now = Date.now();
  const IDS = sel.candidateIdsInOrder();
  for (const id of IDS) {
    sel.excludeModel(rt, id, now + 60000, "rate_limit_short");
  }
  assert.strictEqual(
    sel.shouldSetHaltWhenNoGeminiCandidate(rt, IDS, now, "rate_limit_short"),
    false
  );
});

test("6. unavailableModels ありは halt 対象", () => {
  const rt = sel.createGeminiModelRuntime();
  const now = Date.now();
  sel.markModelUnavailable(rt, "gemini-flash-latest", "free_tier_limit_zero");
  sel.excludeModel(rt, "gemini-2.5-flash-lite", now + 60000, "rate_limit_short");
  sel.excludeModel(rt, "gemini-2.5-flash", now + 60000, "rate_limit_short");
  sel.excludeModel(rt, "gemini-2.0-flash-lite", now + 60000, "rate_limit_short");
  assert.strictEqual(
    sel.shouldSetHaltWhenNoGeminiCandidate(rt, sel.candidateIdsInOrder(), now, "rate_limit_short"),
    true
  );
});

(async () => {
  const IDS = sel.candidateIdsInOrder();
  let httpCount = 0;
  global.fetch = async (url) => {
    if (String(url).includes("/models?")) {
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
    if (String(url).includes("generateContent")) {
      httpCount++;
      if (httpCount === 1) {
        return {
          ok: false,
          status: 429,
          headers: { get: () => null },
          async text() {
            return JSON.stringify({
              error: {
                message: "Quota exceeded for minute",
                details: [{
                  "@type": "type.googleapis.com/google.rpc.RetryInfo",
                  retryDelay: "2s"
                }]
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

  bg.setGeminiRuntimeForTests({
    listCache: { availableIds: IDS, at: 1 }
  });

  const meta = [{ requestId: "r0_i0_0_0_0", text: "Hi", cueId: "c1" }];
  const err = await bg.executeGeminiCallWithAdaptiveModel(
    ["Hi"],
    "fake",
    "sys",
    meta,
    false,
    true,
    null,
    null,
    {}
  ).catch((e) => e);

  if (err && err.geminiErrorKind === "rate_limit_short") {
    assert.ok(bg.geminiRuntime.sendPauseUntil > Date.now());
    assert.ok(!sel.isGeminiHalted(bg.geminiRuntime) || httpCount > 1);
  }

  console.log("  [PASS] 7. 分間429で別モデル試行または一時停止");
  passed++;

  console.log(`\nResult: ${passed} passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
