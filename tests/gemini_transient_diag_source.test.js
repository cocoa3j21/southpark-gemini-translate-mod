/**
 * P0-1 / P0-2 の検証:
 *  - 一時除外の診断を selector が本実装する（background のフォールバックは安全網）
 *  - 除外理由を候補ごとに保持する（excludedMeta = { [id]: { kind, since } }。excludedUntil は不変＝storage 互換）
 *  - 診断は読み取り専用（isModelExcluded のような削除副作用を持たない）
 */
const assert = require("assert");
const sel = require("../gemini_model_selector.js");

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

// bg 経由の一覧は Lite のみを通すため、候補は Lite 全集で揃える
const IDS = sel.candidateIdsInOrder().filter(sel.isLiteCandidateId);

function freshRuntime(patch) {
  return sel.createGeminiModelRuntime(Object.assign({
    activeModelId: IDS[0],
    excludedUntil: {},
    unavailableModels: {},
    geminiHalt: { active: false },
    listCache: { at: Date.now(), availableIds: IDS.slice(), apiVersion: "v1beta" }
  }, patch || {}));
}

console.log("=== transient exclusion diag (P0-1 / P0-2) ===\n");

test("1. 本実装が公開されている", () => {
  assert.strictEqual(typeof sel.summarizeActiveTransientExclusions, "function");
});

test("2. 除外中の候補を modelId / remainMs / untilIso で返す", () => {
  const r = freshRuntime();
  const until = Date.now() + 60000;
  sel.excludeModel(r, IDS[0], until, "rate_limit_short");
  const rows = sel.summarizeActiveTransientExclusions(r, Date.now());
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].modelId, IDS[0]);
  assert.strictEqual(new Date(rows[0].untilIso).getTime(), until);
  assert.ok(rows[0].remainMs > 55000 && rows[0].remainMs <= 60000, "remainMs=" + rows[0].remainMs);
});

test("3. P0-2: 除外理由が候補ごとに復元できる", () => {
  const r = freshRuntime();
  const now = Date.now();
  sel.excludeModel(r, IDS[0], now + 60000, "daily_quota");
  sel.excludeModel(r, IDS[1], now + 90000, "server_error");
  const rows = sel.summarizeActiveTransientExclusions(r, Date.now());
  const byId = Object.fromEntries(rows.map((x) => [x.modelId, x.reason]));
  assert.strictEqual(byId[IDS[0]], "daily_quota");
  assert.strictEqual(byId[IDS[1]], "server_error");
});

test("4. 診断は読み取り専用（isModelExcluded と違い Map を消さない）", () => {
  const r = freshRuntime();
  const past = Date.now() - 1000;
  r.excludedUntil.set(IDS[0], past);
  const before = r.excludedUntil.size;
  const rows = sel.summarizeActiveTransientExclusions(r, Date.now());
  assert.deepStrictEqual(rows, [], "期限切れを列挙した");
  assert.strictEqual(r.excludedUntil.size, before, "診断が excludedUntil を削除した");
});

test("5. 期限切れ除外は列挙しない", () => {
  const r = freshRuntime();
  sel.excludeModel(r, IDS[0], Date.now() - 1000, "rate_limit_short");
  assert.deepStrictEqual(sel.summarizeActiveTransientExclusions(r, Date.now()), []);
});

test("6. 永久除外（unavailableModels）は一時除外に出さない", () => {
  const r = freshRuntime();
  sel.markModelUnavailable(r, IDS[0], "404_not_found");
  sel.excludeModel(r, IDS[1], Date.now() + 60000, "server_error");
  const rows = sel.summarizeActiveTransientExclusions(r, Date.now());
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].modelId, IDS[1]);
});

test("7. storage 往復で excludedMeta（{kind, since}）が復元される", () => {
  const r = freshRuntime();
  const until = Date.now() + 600000;
  sel.excludeModel(r, IDS[0], until, "daily_quota");
  const ser = sel.serializeRuntime(r);
  assert.strictEqual(typeof ser.excludedUntil[IDS[0]], "number", "excludedUntil の形が変わった");
  assert.strictEqual(ser.excludedMeta[IDS[0]].kind, "daily_quota");
  assert.strictEqual(typeof ser.excludedMeta[IDS[0]].since, "number", "since が数値でない");
  const r2 = sel.createGeminiModelRuntime(ser);
  const rows = sel.summarizeActiveTransientExclusions(r2, Date.now());
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].reason, "daily_quota");
});

test("8. 旧 storage データ（excludedMeta 無し）でも安全", () => {
  const r2 = sel.createGeminiModelRuntime({
    activeModelId: IDS[0],
    excludedUntil: { [IDS[0]]: Date.now() + 60000 },
    listCache: { at: Date.now(), availableIds: IDS.slice() }
  });
  assert.ok(r2.excludedMeta && typeof r2.excludedMeta === "object");
  const rows = sel.summarizeActiveTransientExclusions(r2, Date.now());
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].reason, r2.lastSwitchReason, "lastSwitchReason にフォールバックしていない");
});

test("9. 非 Lite の除外メタは掃除され、allowlist 外の Lite は保持される", () => {
  const r = freshRuntime();
  r.excludedMeta = {
    "gemini-flash-latest": { kind: "server_error", since: 1 },
    "gemini-9.9-flash-lite": { kind: "daily_quota", since: 1 }
  };
  sel.sanitizeRuntimeModels(r);
  assert.strictEqual(r.excludedMeta["gemini-flash-latest"], undefined, "非 Lite の除外が残った");
  assert.ok(r.excludedMeta["gemini-9.9-flash-lite"], "allowlist 外 Lite の除外が消えた（自動更新と不整合）");
});

test("10. クレデンシャル変更で除外メタも消える", () => {
  const r = freshRuntime();
  sel.excludeModel(r, IDS[0], Date.now() + 60000, "daily_quota");
  sel.resetRuntimeForNewApiCredential(r);
  assert.deepStrictEqual(r.excludedMeta, {});
});

test("11. 既存の状態フィールドは従来どおり（lastSwitchReason 単一スロットも不変）", () => {
  const r = freshRuntime();
  sel.excludeModel(r, IDS[0], Date.now() + 60000, "daily_quota");
  sel.excludeModel(r, IDS[1], Date.now() + 60000, "server_error");
  assert.strictEqual(r.lastSwitchReason, "server_error", "lastSwitchReason の挙動が変わった");
  assert.strictEqual(r.excludedUntil.get(IDS[0]) > Date.now(), true);
  assert.strictEqual(r.activeModelId, null, "activeModelId を落らす既存挙動が変わった");
});

test("12. pruneStaleExcludedMeta は除外無し/期限切れのメタだけ消す（bg:1949 の未実装だった呼び出し）", () => {
  const r = freshRuntime();
  const now = Date.now();
  sel.excludeModel(r, IDS[0], now + 60000, "daily_quota");
  sel.excludeModel(r, IDS[1], now - 1000, "server_error");
  r.excludedMeta[IDS[2]] = { kind: "auth_failure", since: now - 9000 };
  const removed = sel.pruneStaleExcludedMeta(r, now);
  assert.strictEqual(removed, 2, "removed=" + removed);
  assert.ok(r.excludedMeta[IDS[0]], "現役除外のメタを消した");
  assert.strictEqual(r.excludedMeta[IDS[1]], undefined, "期限切れのメタを残した");
  assert.strictEqual(r.excludedMeta[IDS[2]], undefined, "除外無しメタを残した");
  assert.strictEqual(r.excludedUntil.get(IDS[0]) > now, true, "除外自体を解除した");
});

console.log(`\n${passed} tests passed.`);
