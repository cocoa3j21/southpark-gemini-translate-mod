/**
 * 字幕なし時の黒枠オーバーレイ非表示
 */

const assert = require("assert");

function makeClassList() {
  const set = new Set();
  return {
    _c: set,
    add(cls) { set.add(cls); },
    remove(cls) { set.delete(cls); },
    has(cls) { return set.has(cls); }
  };
}

function mockContainer() {
  return {
    _html: "",
    classList: makeClassList(),
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; },
    setAttribute() {},
    removeAttribute() {}
  };
}

function mockTrack(cues, currentTime) {
  return {
    mode: "hidden",
    kind: "subtitles",
    cues: cues || [],
    activeCues: null,
    get length() { return this.cues.length; }
  };
}

function cue(id, text, start, end) {
  return { id, text, startTime: start, endTime: end };
}

function videoAt(t, cues) {
  return {
    currentTime: t,
    textTracks: [mockTrack(cues, t)],
    length: 1,
    classList: makeClassList()
  };
}

global.chrome = {
  runtime: {
    id: "t",
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: () => Promise.resolve({ success: true, translations: [] })
  },
  storage: {
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener: () => {} }
  }
};

const baseDocument = {
  createElement: () => {
    const el = { innerHTML: "" };
    Object.defineProperty(el, "textContent", {
      set(v) {
        el.innerHTML = String(v);
      },
      get() {
        return el.innerHTML;
      }
    });
    return el;
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  fullscreenElement: null,
  body: { appendChild: () => {} },
  getElementById: () => null
};
global.document = { ...baseDocument };
function withDocument(patch) {
  global.document = { ...baseDocument, ...patch };
}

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

console.log("=== Subtitle Empty Frame / Visibility ===\n");

test("1. 初期状態：コンテナは非表示", () => {
  const c = mockContainer();
  content.setSubtitleOverlayVisible(c, false);
  assert.ok(c.classList.has("sp-subtitle-hidden"));
});

test("2. 有効cueなし：HTML空・非表示", () => {
  const container = mockContainer();
  const v = videoAt(50, [cue("a", "Past", 0, 10)]);
  withDocument({ getElementById: (id) => (id === "sp-subtitle-container" ? container : null) });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  assert.strictEqual(container.innerHTML, "");
  assert.ok(container.classList.has("sp-subtitle-hidden"));
});

test("3. 空白・改行のみは枠を生成しない", () => {
  const html = content.buildSubtitleOverlayHtml(
    [{ orig: "   \n  ", trans: "", isTranslated: false, cueId: "w" }],
    "japanese_only"
  );
  assert.strictEqual(html, "");
});

test("4. 未翻訳は原文表示→翻訳後は訳文に差し替え", () => {
  const item = { orig: "Hi", trans: "Hi", isTranslated: false, cueId: "x" };
  let html = content.buildSubtitleOverlayHtml([item], "japanese_only");
  assert.ok(html.includes("Hi"));
  item.isTranslated = true;
  item.trans = "やあ";
  html = content.buildSubtitleOverlayHtml([item], "japanese_only");
  assert.ok(html.includes("やあ"));
  assert.ok(!html.includes(">Hi<"));
});

test("5. cue終了後は非表示", () => {
  const container = mockContainer();
  const v = videoAt(5, [cue("a", "Short", 0, 11)]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  assert.ok(!container.classList.has("sp-subtitle-hidden"));
  v.currentTime = 15;
  content.renderActiveSubtitles(v);
  assert.strictEqual(container.innerHTML, "");
  assert.ok(container.classList.has("sp-subtitle-hidden"));
});

test("6. シークで表示復帰", () => {
  const container = mockContainer();
  const v = videoAt(100, [cue("a", "Later", 98, 102)]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  assert.ok(container.innerHTML.includes("Later"));
  v.currentTime = 50;
  content.renderActiveSubtitles(v);
  assert.ok(container.classList.has("sp-subtitle-hidden"));
  v.currentTime = 99;
  content.renderActiveSubtitles(v);
  assert.ok(!container.classList.has("sp-subtitle-hidden"));
});

test("7. 同一内容で innerHTML を再設定しない", () => {
  const container = mockContainer();
  let writes = 0;
  const origSet = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(container), "innerHTML");
  Object.defineProperty(container, "innerHTML", {
    get() { return this._html; },
    set(v) { writes++; this._html = v; }
  });
  const v = videoAt(1, [cue("a", "Line", 0, 5)]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  const n = writes;
  content.renderActiveSubtitles(v);
  assert.strictEqual(writes, n);
  void origSet;
});

test("8. english_only（表示オフ）で枠を消す", () => {
  const container = mockContainer();
  container._html = "<div class='sp-subtitle-box'>x</div>";
  container.classList.remove("sp-subtitle-hidden");
  const v = videoAt(1, [cue("a", "Line", 0, 5)]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "english_only", style: "kotera" }
  });
  content.renderActiveSubtitles(v);
  assert.strictEqual(container.innerHTML, "");
  assert.ok(container.classList.has("sp-subtitle-hidden"));
});

test("9. ハイフン1つだけの cue は枠ごと非表示", () => {
  const container = mockContainer();
  const v = videoAt(1, [cue("dash", "-", 0, 5)]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  assert.strictEqual(container.innerHTML, "");
  assert.ok(container.classList.has("sp-subtitle-hidden"));
});

test("10. 次の字幕で正常に再表示", () => {
  const container = mockContainer();
  const v = videoAt(1, [
    cue("a", "-", 0, 2),
    cue("b", "Hello", 2, 6)
  ]);
  withDocument({ getElementById: () => container });
  content._setState({
    currentVideo: v,
    userSettings: { display_mode: "japanese_only", style: "kotera", mask_kenny_mumble: false }
  });
  content.renderActiveSubtitles(v);
  assert.ok(container.classList.has("sp-subtitle-hidden"));
  v.currentTime = 3;
  content.renderActiveSubtitles(v);
  assert.ok(!container.classList.has("sp-subtitle-hidden"));
  assert.ok(container.innerHTML.includes("Hello"));
});

test("11. 空訳でも原文フォールバックで枠を維持", () => {
  const html = content.buildSubtitleOverlayHtml(
    [{ orig: "Wait", trans: "  ", isTranslated: true, cueId: "f" }],
    "japanese_only"
  );
  assert.ok(html.includes("Wait"));
});

console.log(`\nResult: ${passed} passed`);
process.exit(0);
