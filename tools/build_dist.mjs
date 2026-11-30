/**
 * dist/ に配布ファイルだけを集める（allowlist 方式）。
 * node_modules / tests / docs / backup / tools / release / keys は含めない。
 */
import { rm, mkdir, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");

const FILES = [
  "manifest.json",
  "background.js",
  "content.js",
  "content.css",
  "popup.html",
  "popup.js",
  "gemini_model_selector.js",
  "gemini_send_pace.js",
  "gemini_standard_model.js",
  "translation_revision.js",
  "batch_response_contract.js",
  "context_translation_plan.js",
  "translation_lookup_key.js",
  "bracket_speaker.js",
  "character_name_glossary.js",
  "vocal_stage_display.js",
  "deepl_client.js",
  "gemini_safety_recovery.js",
  "static/icon16.png",
  "static/icon32.png",
  "static/icon48.png",
  "static/icon128.png",
  "README.md"
];

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

let copied = 0;
for (const rel of FILES) {
  const src = path.join(ROOT, rel);
  const dst = path.join(DIST, rel);
  if (!existsSync(src)) {
    console.error(`[build] missing required file: ${rel}`);
    process.exit(1);
  }
  await mkdir(path.dirname(dst), { recursive: true });
  await copyFile(src, dst);
  copied += 1;
}

console.log(`[build] dist created: ${copied} files -> ${DIST}`);