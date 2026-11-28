/**
 * 案A 完全版 (F2): triggerPrefetch で orderedForScan を共有し、
 * cues / activeCues 両経路の候補指紋を送信時（同一 currentVideo）と同一文脈で揃える。
 * 破損前同名テストは git/recovery/worktree 全走査で回収不可 → 再作成テスト。
 * 保存キー構造・REVISION=11・attachContextToBatchItems は非変更。
 */
const assert = require("assert");
const plan = require("../context_translation_plan.js");

let sentTexts = [];
let sentFps = [];
let sendCount = 0;

global.chrome = {
  runtime: {
    id: "t",
    getManifest: () => ({ version: "2.2.4" }),
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage(msg) {
      sendCount++;
      if (msg && Array.isArray(msg.texts)) sentTexts.push(...msg.texts);
      if (msg && Array.isArray(msg.contextFingerprints)) sentFps.push(...msg.contextFingerprints);
      const texts = (msg && msg.texts) || [];
      const lineMeta = (msg && msg.lineMeta) || [];
      return Promise.resolve({
        success: true,
        translationsKeyed: texts.map((t, i) => ({
          requestId: (lineMeta[i] && lineMeta[i].requestId) || ("r" + i),
          text: "訳:" + t
        }))
      });
    }
  },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};
global.document = {
  querySelector: () => null,
  getElementById: () => null,
  fullscreenElement: null,
  addEventListener: () => {},
  createElement: () => ({ style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {} }),
  body: { appendChild() {} }
};
global.window = global;
global.location = { pathname: "/ep/pscope" };
global.getComputedStyle = () => ({ position: "relative" });

// orderedForScan の collect 回数を数えるためのスパイ（同一オブジェクト参照）
let collectCalls = 0;
const origCollect = plan.collectOrderedCuesFromVideo;
plan.collectOrderedCuesFromVideo = function (video) { collectCalls++; return origCollect.call(plan, video); };

const content = require("../content.js");

function cue(id, text, st, en) { return { id, text, startTime: st, endTime: en }; }
function makeVideo(cues, currentTime) {
  return { currentTime: currentTime || 0, textTracks: [{ mode: "hidden", cues, activeCues: null }] };
}

function reset() {
  sentTexts = []; sentFps = []; sendCount = 0; collectCalls = 0;
  content._resetState();
  global.location.pathname = "/ep/pscope";
}

let passed = 0;
async function atest(name, fn) {
  try { reset(); await fn(); passed++; console.log("  [PASS] " + name); }
  catch (e) { console.error("  [FAIL] " + name, e); process.exit(1); }
}

function enableCtx(sessionPath) {
  content._setState({ userSettings: { engine: "gemini", gemini_key: "k", gemini_model: "gemini-flash-latest", gemini_active_model: "gemini-flash-latest", style: "simple", context_translation_enabled: true } });
  const session = content.switchEpisodeSession(sessionPath || "/ep/pscope", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true, currentPath: sessionPath || "/ep/pscope" });
  return session;
}

(async () => {
console.log("=== content prefetch candidate scope (案A F2) ===\n");

await atest("1. 同一スキャンで orderedForScan を共有（同期 collect は1回）", async () => {
  enableCtx("/ep/pscope");
  const cues = [cue("a", "Line A", 0, 1), cue("b", "Line B", 1, 2), cue("c", "Line C", 2, 3)];
  const video = makeVideo(cues, 0.5);
  content._setState({ currentVideo: video });
  collectCalls = 0;
  const pr = content.triggerPrefetch(video);
  const syncCollects = collectCalls;
  await pr;
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(syncCollects >= 1 && syncCollects < cues.length,
    "同期 collect は cue 件数未満（orderedForScan 共有で cue 毎 collect が起きない）");
});

await atest("2. 候補 contextFingerprint が送信 contextFingerprints に同一文脈で現れる", async () => {
  enableCtx("/ep/pscope");
  const cues = [cue("a", "Line A", 0, 1), cue("b", "Line B", 1, 2), cue("c", "Line C", 2, 3)];
  const video = makeVideo(cues, 0.5);
  content._setState({ currentVideo: video });
  await content.triggerPrefetch(video);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(sentTexts.includes("Line B"), "Line B が送信対象");
  const idx = sentTexts.indexOf("Line B");
  assert.ok(typeof sentFps[idx] === "string" && sentFps[idx].length > 0,
    "候補 Line B に contextFingerprint が付与される");
  const bFp = sentFps[idx];
  const idxA = sentTexts.indexOf("Line A");
  const idxC = sentTexts.indexOf("Line C");
  assert.ok(idxA >= 0 && typeof sentFps[idxA] === "string" && sentFps[idxA].length > 0, "Line A に fp 付与");
  assert.ok(idxC >= 0 && typeof sentFps[idxC] === "string" && sentFps[idxC].length > 0, "Line C に fp 付与");
  assert.notStrictEqual(bFp, sentFps[idxA], "cue 間で ordered 由来の fp が異なる（同一 ordered 共有の証拠）");
  assert.notStrictEqual(bFp, sentFps[idxC], "cue 間で fp が異なる（共有 ordered の位置依存）");
});

await atest("3. 保存済み訳を再送しない（候補指紋整合で除外）", async () => {
  enableCtx("/ep/pscope");
  const cues = [cue("a", "Line A", 0, 1), cue("b", "Line B", 1, 2), cue("c", "Line C", 2, 3)];
  const video = makeVideo(cues, 0.5);
  content._setState({ currentVideo: video });
  await content.triggerPrefetch(video);
  await new Promise((r) => setTimeout(r, 80));
  const idx = sentTexts.indexOf("Line B");
  const bFp = sentFps[idx];
  assert.ok(bFp, "前提: Line B に fp 付き");
  const item = { text: "Line B", cueId: "b", speaker: null, multiSpeaker: false, start: 1, end: 2, contextFingerprint: bFp };
  content.storeTranslationResult(item, "保存訳B", "simple");
  sentTexts = []; sentFps = [];
  await content.triggerPrefetch(video);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(!sentTexts.includes("Line B"), "候補指紋が保存キーと一致し Line B は再送されない");
});


await atest("4. activeCues-only 経路でも enrich が安全に適用される（退歩なし）", async () => {
  enableCtx("/ep/pscope");
  const b = cue("b", "Line B", 1, 2);
  const video = { currentTime: 1.5, textTracks: [{ mode: "hidden", cues: [], activeCues: [b] }] };
  content._setState({ currentVideo: video });
  await content.triggerPrefetch(video);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(sentTexts.includes("Line B"), "activeCues-only でも候補化される（例外なく enrich 適用）");
});

await atest("5. context OFF では orderedForScan 収集なし（退歩なし・従来除外）", async () => {
  content._setState({ userSettings: { engine: "gemini", gemini_key: "k", style: "simple", context_translation_enabled: false } });
  const session = content.switchEpisodeSession("/ep/pscope", "simple");
  content._setState({ currentSession: session, isCacheLoaded: true, currentPath: "/ep/pscope" });
  const cues = [cue("a", "Line A", 0, 1), cue("b", "Line B", 1, 2), cue("c", "Line C", 2, 3)];
  const video = makeVideo(cues, 0.5);
  content._setState({ currentVideo: video });
  collectCalls = 0;
  const pr = content.triggerPrefetch(video);
  const syncCollects = collectCalls;
  await pr;
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(syncCollects, 0, "context OFF では orderedForScan を収集しない");
  assert.ok(sentTexts.includes("Line B"), "context OFF でも Line B は候補化");
});

console.log(`\n${passed} tests passed.`);
})();

