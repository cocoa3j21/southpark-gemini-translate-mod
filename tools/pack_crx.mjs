/**
 * dist/ から自己署名 CRX3 を作成する（release/ に出力）。
 * 秘密鍵は keys/ に生成され、.gitignore で管理外。
 */
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const RELEASE = path.join(ROOT, "release");
const KEYS = path.join(ROOT, "keys");
const KEY = path.join(KEYS, "southpark-ai-translate.pem");
const CRX = path.join(RELEASE, "southpark-ai-translate-v2.2.4.crx");
const CLI = path.join(ROOT, "node_modules", "crx3", "bin", "crx3.js");

if (!existsSync(DIST)) {
  console.error("[crx] dist/ がありません。先に npm run build を実行してください。");
  process.exit(1);
}
if (!existsSync(CLI)) {
  console.error("[crx] crx3 が見つかりません。npm install を実行してください。");
  process.exit(1);
}

await mkdir(RELEASE, { recursive: true });
await mkdir(KEYS, { recursive: true });

execFileSync(process.execPath, [CLI, "-p", KEY, "-o", CRX, DIST], { stdio: "inherit" });

console.log(`[crx] created: ${CRX}`);
console.log(`[crx] key: ${KEY} (git 管理外・配布禁止)`);