/**
 * dist/ を Chrome Web Store 用 ZIP に圧縮する（release/ に出力）。
 * ZIP のルートに manifest.json が来るよう dist/* を圧縮する。
 */
import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = process.cwd();
const DIST = path.join(ROOT, "dist");
const RELEASE = path.join(ROOT, "release");
const ZIP = path.join(RELEASE, "southpark-ai-translate-v2.2.4.zip");

if (!existsSync(DIST)) {
  console.error("[zip] dist/ がありません。先に npm run build を実行してください。");
  process.exit(1);
}

await mkdir(RELEASE, { recursive: true });
await rm(ZIP, { force: true });

const script = `Compress-Archive -Path '${DIST}\\*' -DestinationPath '${ZIP}' -Force`;
execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { stdio: "inherit" });

console.log(`[zip] created: ${ZIP}`);