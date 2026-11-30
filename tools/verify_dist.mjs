/**
 * dist/ の内容を検証する。
 * - 許可リスト外のファイルが無いこと
 * - 必須ファイルが揃っていること
 * - manifest.json が JSON として妥当で、32px アイコンが登録されていること
 */
import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DIST_FILES } from "./dist_files.mjs";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");

if (!existsSync(DIST)) {
  console.error("[verify] dist/ がありません。先に npm run build を実行してください。");
  process.exit(1);
}

async function walk(dir) {
  const out = [];
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

const files = (await walk(DIST)).map((f) => path.relative(DIST, f).split(path.sep).join("/"));
const allowed = new Set(DIST_FILES);

const missing = DIST_FILES.filter((f) => !files.includes(f));
const unexpected = files.filter((f) => !allowed.has(f));
const errors = [];

if (missing.length) errors.push(`missing: ${missing.join(", ")}`);
if (unexpected.length) errors.push(`unexpected: ${unexpected.join(", ")}`);

const manifest = JSON.parse(await readFile(path.join(DIST, "manifest.json"), "utf8"));
if (!manifest.icons || !manifest.icons["32"]) errors.push("manifest.icons に 32 がありません");
if (manifest.name !== "South Park AI Translate (Mod版)") errors.push(`manifest.name が想定外: ${manifest.name}`);
if (manifest.version !== "2.2.4") errors.push(`manifest.version が想定外: ${manifest.version}`);
if (!Array.isArray(manifest.permissions) || manifest.permissions.length !== 1 || manifest.permissions[0] !== "storage") {
  errors.push(`manifest.permissions が想定外: ${JSON.stringify(manifest.permissions)}`);
}

if (errors.length) {
  console.error("[verify] FAILED");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(`[verify] OK: ${files.length} files, manifest/icons 32 = ok`);