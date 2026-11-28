/**
 * P1 手順1-2: (status, message) → {kind, isRetryable, 待機} の現状表を作る。
 * 3経路を同じ入力で流し、**違いを実測**する（一本化後の回帰検出用）。
 *   A = bg.classifyError(err)                （bg:586、内部で selector を呼ぶ）
 *   B/C = enrichClassificationWithRetry(classifyGeminiHttpError(...))  （bg:2107 / bg:2556）
 * 待機長は bg:2126-2135 の実ルール（rate_limit_short→pace、server_error→90秒、
 * excludeUntilMs→それ、その他 excludeModel→15分、permanent→無限）で算出する。
 * ※ 本ファイルは既存テストを一切変更しない（リファクタ前の安全な基準線）。
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} }
  },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require("../background.js");
const sel = require("../gemini_model_selector.js");
const pace = require("../gemini_send_pace.js");

const RETRY_INFO = '{"error":{"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"45s"}]}}';
const QUOTA_GENERIC = '{"error":{"message":"Quota exceeded for quota metric","status":"RESOURCE_EXHAUSTED"}}';
const DAILY = '{"error":{"message":"You have exceeded your daily limit","status":"RESOURCE_EXHAUSTED"}}';
const LIMIT_ZERO = '{"error":{"message":"Quota exceeded. quota: GenerateContentRequestsPerMinutePerProject, limit: 0, value: 0"}}';
const SHARED = '{"error":{"message":"You have exceeded your shared project quota","status":"RESOURCE_EXHAUSTED"}}';
const NOT_FOUND = '{"error":{"message":"Model not found.","status":"NOT_FOUND"}}';
const UNAVAILABLE = '{"error":{"message":"The API is currently experiencing a high volume of requests","status":"UNAVAILABLE"}}';
const KEY_BAD = '{"error":{"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}';
const PERM = '{"error":{"message":"Permission denied","status":"PERMISSION_DENIED"}}';
const BADREQ = '{"error":{"message":"Bad request","status":"INVALID_ARGUMENT"}}';

const CASES = [
  ["429 + RetryInfo(45s)", 429, RETRY_INFO, null],
  ["429 quota 一般", 429, QUOTA_GENERIC, null],
  ["429 daily limit", 429, DAILY, null],
  ["429 limit:0", 429, LIMIT_ZERO, null],
  ["429 shared project", 429, SHARED, null],
  ["429 + Retry-After 見出し", 429, QUOTA_GENERIC, 30000],
  ["404 NOT_FOUND", 404, NOT_FOUND, null],
  ["503 過負荷", 503, UNAVAILABLE, null],
  ["500", 500, '{"error":{"message":"internal"}}', null],
  ["401 キー不正", 401, KEY_BAD, null],
  ["403 permission", 403, PERM, null],
  ["400 bad request", 400, BADREQ, null],
  ["200 本文のみ(種別なし)", 0, "unknown failure", null]
];

/** 経路 B/C（bg:2107 / bg:2556 と同一構成） */
function pathBC(status, body, headerRetryMs) {
  return sel.enrichClassificationWithRetry(
    sel.classifyGeminiHttpError(status, body),
    body,
    headerRetryMs
  );
}

/** 経路 A（bg:586）。実運用では bg:2553-2554 が Retry-After ヘッダーを解析し
 *  err.retryAfterMs に載せる（bg:2113 相当）ので、ここでも同じ前提で渡す。 */
function pathA(status, body, headerRetryMs) {
  const err = new Error(body);
  err.status = status || undefined;
  if (typeof headerRetryMs === "number") err.retryAfterMs = headerRetryMs;
  return bg.classifyError(err);
}

/** bg:2126-2135 の除外長 */
function exclusionDesc(cls, now) {
  if (cls.permanentUnavailable) return "permanent";
  if (!(cls.excludeModel || cls.kind === "rate_limit_short")) return "none";
  if (cls.kind === "rate_limit_short") {
    const until = pace.rateLimitPauseUntilFromClassification(cls, now);
    return String(Math.round((until - now) / 1000) + "s");
  }
  if (cls.kind === "server_error") return "90s";
  if (typeof cls.excludeUntilMs === "number") return String(Math.round((cls.excludeUntilMs - now) / 1000) + "s");
  return "900s";
}

console.log("=== P1 手順1: 分類の現状表（3経路の実測）===\n");

const rows = [];
for (const [label, status, body, headerRetry] of CASES) {
  const now = Date.now();
  const bc = pathBC(status, body, headerRetry);
  const a = pathA(status, body, headerRetry);
  rows.push({
    case: label,
    kind_BC: bc.kind,
    kind_A: a.geminiErrorKind,
    isRetry_BC: bc.isRetryable,
    isRetry_A: a.isRetryable,
    retryAfter_BC: bc.retryAfterMs == null ? null : bc.retryAfterMs,
    retryAfter_A: a.retryAfterMs,
    quotaAt_BC: bc.quotaRetryAt == null ? null : bc.quotaRetryAt,
    quotaAt_A: a.quotaRetryAt,
    switchable: bc.switchable,
    exclude_BC: exclusionDesc(bc, now),
    stopAll: !!bc.stopAllCandidates
  });
}
console.table(rows);

const fmt = (v) => (v === null || v === undefined ? "—" : String(v));
const lines = [];
for (const r of rows) {
  lines.push(
    [r.case, r.kind_BC, r.kind_A, fmt(r.isRetry_BC), fmt(r.isRetry_A), fmt(r.retryAfter_BC), fmt(r.retryAfter_A), fmt(r.quotaAt_A), r.exclude_BC].join("\t")
  );
}
console.log("case\tkind_BC\tkind_A\tretry_BC\tretry_A\tafter_BC\tafter_A\tquotaAt_A\texclude");
lines.forEach((l) => console.log(l));

// 差異1（既知・固定）: status が無い/0 の入力だけ A と B/C がズレる。
// A は bg:590 の status が無ければ 500 にフォールバック → server_error（再試行可）。
// B/C は status=0 → kind=unknown（再試行不可）。fetch 失敗系で結論が分岐する。
const kindMismatch = rows.filter((r) => r.kind_A && r.kind_A !== r.kind_BC);
assert.deepStrictEqual(kindMismatch.map((r) => r.case), ["200 本文のみ(種別なし)"],
  "kind のズレは status 欠落時のみ（A の 500 フォールバック）。範囲が変わったなら意図確認が必要");
const retryMismatch = rows.filter((r) => r.isRetry_A !== r.isRetry_BC);
assert.deepStrictEqual(retryMismatch.map((r) => r.case), ["200 本文のみ(種別なし)"],
  "isRetryable の不一致が status 欠落以外に広がった");

// 差異2（P1②で解消）: 従来 A は err.retryAfterMs のみを見ていたため、selector が
// RetryInfo / Retry-After から復元した待機長が捨てられていた。
// 修正後は引き継がれるはずなので、**ズレていたら失敗**にする（再発の自動検出）。
const lostAfter = rows.filter((r) => r.retryAfter_BC != null && r.retryAfter_A !== r.retryAfter_BC);
assert.deepStrictEqual(lostAfter.map((r) => r.case), [], "差異2 再発: A で retryAfterMs が失われている");
const fixedCases = rows.filter((r) => r.retryAfter_BC != null);
assert.strictEqual(fixedCases.length, 2, "retryAfter が復元される入力数が変わった");
assert.ok(fixedCases.every((r) => r.retryAfter_A === r.retryAfter_BC), "A が B/C と同じ待機長を返していない");
console.log("\n[差異2 解消] " + fixedCases.map((r) => r.case + " → A=" + r.retryAfter_A).join(" / "));

// 差異3（要注意）: "shared project quota" は shared_quota にならず rate_limit_short（60秒除外・再試行可）。
// limit:0 のほうが shared_quota になる。判定が文言依存で漏れている可能性があり、一本化時に要判断。
const sharedCase = rows.find((r) => r.case === "429 shared project");
assert.strictEqual(sharedCase.kind_BC, "rate_limit_short", "shared project の判定が変わった（今は未捕捉）");

// 永久扱いは model_inaccessible（404）のみ。free_tier_limit_zero はこの集合では未出現。
const perm = rows.filter((r) => r.exclude_BC === "permanent").map((r) => r.kind_BC);
assert.deepStrictEqual(Array.from(new Set(perm)), ["model_inaccessible"], "永久除外の内訳が変わった");

// 15分フォールバック（bg:2105）は daily_quota に出る＝現行の実機挙動と一致する候補
const long15 = rows.filter((r) => r.exclude_BC === "900s");
assert.deepStrictEqual(long15.map((r) => r.kind_BC), ["daily_quota"], "15分フォールバックの対象が変わった");
console.log("[差異4] 15分フォールバック対象 = " + long15.map((r) => r.case + "→" + r.kind_BC).join(", "));

// 全停止候補（stopAllCandidates）は shared_quota のみ
const stopAll = rows.filter((r) => r.stopAll).map((r) => r.kind_BC);
assert.deepStrictEqual(Array.from(new Set(stopAll)), ["shared_quota"], "全停止候補の内訳が変わった");

// 待機長の基準線（一本化後に変わったら気づく）
const expectWait = {
  "429 + RetryInfo(45s)": "45s",
  "429 quota 一般": "60s",
  "429 daily limit": "900s",
  "429 limit:0": "none",
  "429 shared project": "60s",
  "429 + Retry-After 見出し": "30s",
  "404 NOT_FOUND": "permanent",
  "503 過負荷": "90s",
  "500": "90s",
  "401 キー不正": "none",
  "403 permission": "none",
  "400 bad request": "none",
  "200 本文のみ(種別なし)": "none"
};
for (const r of rows) {
  assert.strictEqual(r.exclude_BC, expectWait[r.case], r.case + " の待機長が変化: " + r.exclude_BC);
}

console.log("\n表を固定完了（既存テストは無変更）。この 13 行 × 11 列が P1 一本化後の期待値基準。");

console.log("\n表の固定完了（既存テストは無変更）。この rows を基準に P1 の一本化差分を判定する。");
