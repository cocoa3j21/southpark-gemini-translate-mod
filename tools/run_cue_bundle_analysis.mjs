#!/usr/bin/env node
/**
 * cues-only バンドルの分析レポート出力（Cursor 用。ユーザーに Node 実行は求めない）。
 * Usage: node tools/run_cue_bundle_analysis.mjs <bundle.json> [--out report.json]
 */

import fs from "node:fs";
import path from "node:path";

global.chrome = {
  runtime: { id: "analysis", onInstalled: { addListener: () => {} }, onMessage: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
};

const { analyzeCueBundle } = await import("./subtitle_cue_analytics.mjs");

const bundlePath = process.argv[2];
const outIdx = process.argv.indexOf("--out");
const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;

if (!bundlePath) {
  console.error("Usage: node tools/run_cue_bundle_analysis.mjs <bundle.json> [--out report.json]");
  process.exit(1);
}

const bundle = JSON.parse(fs.readFileSync(bundlePath, "utf8"));
const report = analyzeCueBundle(bundle);
const { enrichedCues, ...summary } = report;
const deliverable = { ...summary, enrichedCueCount: enrichedCues.length };

if (outPath) {
  const full = { ...deliverable, enrichedCues };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(full, null, 2));
}

console.log(JSON.stringify(deliverable, null, 2));
