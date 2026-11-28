/**
 * F1: translationInflightKey の contextFingerprint 明示除去（再作成テスト）
 * - in-flight/冷却キーは指紋の有無/値に依存しない（対称）
 * - 保存キー(buildTranslationLookupKey)側は指紋で分離される（別体系を維持）
 * - context OFF では従来どおり in-flight==保存キー（退歩なし）
 */
const assert = require("assert");

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translationsKeyed: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  createElement: () => ({
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains: () => false },
    appendChild() {}, setAttribute() {}, removeAttribute() {}
  }),
  body: { appendChild() {}, removeChild() {} }
};
global.window = global;
global.location = { pathname: "/ep/inflight" };
global.getComputedStyle = () => ({ position: "relative" });

const content = require("../content.js");

let passed = 0;
function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

console.log("=== content in-flight key symmetry (F1) ===\n");

test("1. contextFingerprint の有無/値違でも in-flight キーは同一", () => {
  const base = { text: "Shared text", cueId: "c1", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const k0 = content.translationInflightKey(base, "kotera");
  const kA = content.translationInflightKey({ ...base, contextFingerprint: "CTX-A" }, "kotera");
  const kB = content.translationInflightKey({ ...base, contextFingerprint: "CTX-B" }, "kotera");
  assert.strictEqual(k0, kA);
  assert.strictEqual(k0, kB);
});

test("2. 保存キー buildTranslationLookupKey は指紋で分離される", () => {
  const base = { text: "Ctx text", cueId: "c2", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const kPlain = content.buildTranslationLookupKey(base, "kotera");
  const kFp = content.buildTranslationLookupKey({ ...base, contextFingerprint: "CTX-Z" }, "kotera");
  assert.notStrictEqual(kPlain, kFp);
});

test("3. in-flight キーは requestId の有無に依存しない", () => {
  const base = { text: "Req text", cueId: "c3", speaker: null, multiSpeaker: false, start: 0, end: 1 };
  const k = content.translationInflightKey(base, "kotera");
  const kr = content.translationInflightKey({ ...base, requestId: "abc" }, "kotera");
  assert.strictEqual(k, kr);
});

test("4. attachContext 相当(指紋あり)でも cueLineMeta 産と一致", () => {
  const meta = content.cueLineMeta({ text: "Hello world", cueId: "c4", startTime: 10, endTime: 11 });
  const enriched = { ...meta, contextFingerprint: "CTX-EN" };
  assert.strictEqual(
    content.translationInflightKey(meta, "kotera"),
    content.translationInflightKey(enriched, "kotera")
  );
});

test("5. context OFF では in-flight==保存キー（退歩なし）", () => {
  const meta = content.cueLineMeta({ text: "Plain key", cueId: "c5", startTime: 0, endTime: 1 });
  assert.strictEqual(
    content.translationInflightKey(meta, "kotera"),
    content.buildTranslationLookupKey(meta, "kotera")
  );
});

test("6. 冷却キーも指紋に依存せず対称（add/delete/cooling 統合）", () => {
  const meta = content.cueLineMeta({ text: "Cool line", cueId: "c6", startTime: 0, endTime: 1 });
  const kNoFp = content.translationInflightKey(meta, "kotera");
  const kFp = content.translationInflightKey({ ...meta, contextFingerprint: "CTX-C" }, "kotera");
  assert.strictEqual(kNoFp, kFp);
});

console.log(`\n${passed} tests passed.`);
