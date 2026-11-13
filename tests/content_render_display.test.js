/**
 * 字幕オーバーレイ描画（ちらつき対策）の本体検証。
 */

const assert = require("assert");
const content = require("../content.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    content._resetState();
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

function mockTrack(mode, kind) {
  return { mode: mode || "hidden", kind: kind || "subtitles", label: "en" };
}

function mockVideo(tracks, classList) {
  const video = {
    textTracks: tracks || [],
    classList: classList || {
      _c: new Set(),
      add(cls) {
        this._c.add(cls);
      },
      remove(cls) {
        this._c.delete(cls);
      },
      has(cls) {
        return this._c.has(cls);
      }
    }
  };
  for (let i = 0; i < video.textTracks.length; i++) {
    video.textTracks[i] = video.textTracks[i];
  }
  return video;
}

console.log("=== South Park AI Translate Mod - Render Display Test Suite ===\n");

test("1. japanese_only 未翻訳は1枠に原文のみ", () => {
  const items = [{ orig: "Hello", trans: "Hello", isTranslated: false, cueId: "a" }];
  const html = content.buildSubtitleOverlayHtml(items, "japanese_only");
  assert.ok(!html.includes("sp-sub-original"));
  assert.ok(html.includes("Hello"));
  assert.strictEqual((html.match(/sp-sub-translated/g) || []).length, 1);
});

test("2. japanese_only 翻訳済みは訳文のみ（原文と重ねない）", () => {
  const items = [{ orig: "Hello", trans: "こんにちは", isTranslated: true, cueId: "a" }];
  const html = content.buildSubtitleOverlayHtml(items, "japanese_only");
  assert.ok(html.includes("こんにちは"));
  assert.ok(!html.includes(">Hello<"));
});

test("3. bilingual 未翻訳は原文行のみ（訳文行を出さない）", () => {
  const items = [{ orig: "Line", trans: "Line", isTranslated: false, cueId: "b" }];
  const html = content.buildSubtitleOverlayHtml(items, "bilingual");
  assert.ok(html.includes("sp-sub-original"));
  assert.ok(!html.includes("sp-sub-translated"));
});

test("4. bilingual 翻訳済みは原文+訳文", () => {
  const items = [{ orig: "Line", trans: "行", isTranslated: true, cueId: "b" }];
  const html = content.buildSubtitleOverlayHtml(items, "bilingual");
  assert.ok(html.includes("sp-sub-original"));
  assert.ok(html.includes("sp-sub-translated"));
});

test("5. primarySubtitleLine は翻訳有無で切り替え", () => {
  const item = { orig: "O", trans: "T", isTranslated: true };
  assert.strictEqual(content.primarySubtitleLine(item, "japanese_only"), "T");
  const item2 = { orig: "O", trans: "O", isTranslated: false };
  assert.strictEqual(content.primarySubtitleLine(item2, "japanese_only"), "O");
});

test("6. subtitleRenderSignature は同一内容で安定", () => {
  const v = { currentTime: 1.01 };
  const items = [{ orig: "A", trans: "訳", isTranslated: true, cueId: "x" }];
  const s1 = content.subtitleRenderSignature(v, items, "japanese_only");
  const s2 = content.subtitleRenderSignature(v, items, "japanese_only");
  assert.strictEqual(s1, s2);
});

test("7. extensionOverlayControlsSubtitles english_only は false", () => {
  content._setState({ userSettings: { display_mode: "english_only" } });
  assert.strictEqual(content.extensionOverlayControlsSubtitles(), false);
  content._setState({ userSettings: { display_mode: "japanese_only" } });
  assert.strictEqual(content.extensionOverlayControlsSubtitles(), true);
});

test("8. ensureNativeTextTracksHidden は showing を hidden にしクラス付与", () => {
  content._setState({ userSettings: { display_mode: "japanese_only" } });
  const track = mockTrack("showing");
  const video = mockVideo([track]);
  content.ensureNativeTextTracksHidden(video);
  assert.strictEqual(track.mode, "hidden");
  assert.ok(video.classList.has("sp-native-subs-suppressed"));
});

test("9. restoreNativeTextTracksForViewing は保存 mode を復元", () => {
  const track = mockTrack("showing");
  const video = mockVideo([track]);
  content._setState({ userSettings: { display_mode: "japanese_only" } });
  content.ensureNativeTextTracksHidden(video);
  assert.strictEqual(track.mode, "hidden");
  content.restoreNativeTextTracksForViewing(video);
  assert.strictEqual(track.mode, "showing");
  assert.ok(!video.classList.has("sp-native-subs-suppressed"));
});

test("10. renderActiveSubtitles は同一 HTML で innerHTML を再設定しない", () => {
  const track = mockTrack("hidden");
  track.cues = [{ id: "c1", text: "Hi", startTime: 0, endTime: 10 }];
  track.activeCues = null;
  const video = {
    currentTime: 1,
    textTracks: [track],
    length: 1
  };
  let writes = 0;
  const container = {
    _html: "",
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      writes++;
      this._html = v;
    }
  };
  const origGet = global.document && global.document.getElementById;
  global.document = {
    getElementById(id) {
      return id === "sp-subtitle-container" ? container : null;
    },
    createElement(tag) {
      return { tagName: tag.toUpperCase(), textContent: "", innerHTML: "" };
    }
  };

  content._setState({
    currentVideo: video,
    userSettings: {
      display_mode: "japanese_only",
      style: "simple",
      mask_kenny_mumble: false
    }
  });
  content._getState().translatedMap.set("Hi", "やあ");

  content.renderActiveSubtitles(video);
  const afterFirst = writes;
  content.renderActiveSubtitles(video);
  assert.ok(afterFirst >= 1);
  assert.strictEqual(writes, afterFirst);

  if (origGet !== undefined) {
    global.document.getElementById = origGet;
  }
});

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed > 0 ? 1 : 0);
