/**
 * 翻訳スタイルの既定値・エンジン表記・説明文のチェック。
 *
 * - style は「原作風(kotera) / 直訳(simple)」の2択
 * - 既定は原作風（kotera が selected）
 * - 拡張の説明文（popup.html / manifest.json / README.md）に実在人物名・「DVD版」表現が無い
 * - エンジン選択は Gemini / DeepL の2択、DeepL 固有の長い説明は最小限
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8").replace(/\r\n/g, "\n");
const popupJs = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8").replace(/\r\n/g, "\n");
const manifest = fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8").replace(/\r\n/g, "\n");
const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");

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

function styleSelectBlock() {
  const start = popupHtml.indexOf('id="style"');
  const end = popupHtml.indexOf("</select>", start);
  return popupHtml.slice(start, end);
}

console.log("=== style default / engine labels ===\n");

test("1. style は 原作風(kotera) / 直訳(simple) の2択", () => {
  const block = styleSelectBlock();
  assert.ok(block.includes('value="kotera"'), "kotera が無い");
  assert.ok(block.includes('value="simple"'), "simple が無い");
  assert.ok(block.includes("原作風"), "原作風 が無い");
  assert.ok(block.includes("直訳"), "直訳 が無い");
  assert.ok(!block.includes('value="extreme"'), "extreme が残っている");
  assert.ok(!block.includes('value="literal"'), "literal が残っている");
});

test("2. 既定は 原作風（kotera が selected）", () => {
  const block = styleSelectBlock();
  assert.ok(/<option value="kotera" selected>/.test(block), "kotera が selected でない");
  assert.ok(!/<option value="simple" selected>/.test(block), "simple が selected になっている");
});

test("3. popup.js は保存済み style を読み込み、未設定時は HTML の既定（kotera）を尊重する", () => {
  assert.ok(
    popupJs.includes('if (data.style) document.getElementById("style").value = data.style;'),
    "style の読み込み処理が無い"
  );
});

test("4. 実在人物名（小寺・桑原）が拡張の説明文に無い", () => {
  assert.ok(!popupHtml.includes("小寺"), "popup.html に小寺が残っている");
  assert.ok(!popupHtml.includes("桑原"), "popup.html に桑原が残っている");
  assert.ok(!manifest.includes("小寺"), "manifest.json に小寺が残っている");
  assert.ok(!manifest.includes("桑原"), "manifest.json に桑原が残っている");
  assert.ok(!readme.includes("小寺"), "README.md に小寺が残っている");
  assert.ok(!readme.includes("桑原"), "README.md に桑原が残っている");
});

test("5. 「DVD版」の直接表現が無い", () => {
  assert.ok(!/DVD版/.test(popupHtml + manifest + readme), "DVD版 の表現が残っている");
});

test("6. エンジン選択は Gemini / DeepL の2択", () => {
  assert.ok(popupHtml.includes("<span>Gemini</span>"), "Gemini ラベルが無い");
  assert.ok(popupHtml.includes("<span>DeepL</span>"), "DeepL ラベルが無い");
});

test("7. DeepL 固有の長い説明が最小限になっている", () => {
  assert.ok(!popupHtml.includes("Authorization:"), "DeepL の長い説明（Authorization:）が残っている");
  assert.ok(!popupHtml.includes("api-free.deepl.com"), "DeepL の URL 説明が残っている");
});

test("8. manifest.json の説明文はエンジン2択・原作風・「従来の日本語吹替・字幕の雰囲気」を含む", () => {
  assert.ok(manifest.includes("Gemini / DeepL"), "Gemini / DeepL 表記が無い");
  assert.ok(manifest.includes("原作風"), "原作風 表記が無い");
  assert.ok(manifest.includes("従来の日本語吹替・字幕の雰囲気"), "説明表現が無い");
});

test("9. キャッシュ整理は折りたたみ（<details>）である", () => {
  assert.ok(/>キャッシュ整理<\/summary>/.test(popupHtml), "キャッシュ整理が <summary> に無い（折りたたみでない）");
});

console.log(`\n${passed} tests passed.`);