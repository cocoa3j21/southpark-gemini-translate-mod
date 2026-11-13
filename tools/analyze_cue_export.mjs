#!/usr/bin/env node
/**
 * 本家 cue ダンプ + 任意のキャッシュエクスポートを結合し、話者メタ統計と既知問題の突合を行う。
 * 有料 API は呼ばない。公式全文の再配布はしない（ローカル JSON のみ）。
 *
 * 使用例:
 *   node tools/analyze_cue_export.mjs --cues local-analysis/s1e11_cues.json
 *   node tools/analyze_cue_export.mjs --cues ... --cache local-analysis/cache_export.json
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const content = require(path.join(__dirname, "..", "content.js"));
const spCache = require(path.join(__dirname, "..", "translation_revision.js"));
const regression = require(path.join(__dirname, "..", "regression_first_person_sightings.js"));

function parseArgs(argv) {
  const opts = { cues: null, cache: null, bundle: null, trackLabel: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--cues" && argv[i + 1]) opts.cues = argv[++i];
    else if (argv[i] === "--cache" && argv[i + 1]) opts.cache = argv[++i];
    else if (argv[i] === "--bundle" && argv[i + 1]) opts.bundle = argv[++i];
    else if (argv[i] === "--track" && argv[i + 1]) opts.trackLabel = argv[++i];
  }
  return opts;
}

function normalizeBundle(bundle) {
  if (!bundle || bundle.schema !== "sp_episode_analysis_bundle_v1") return null;
  const dump = {
    episodePath: bundle.episodePath,
    collection: bundle.collection || null,
    tracks: bundle.tracks || []
  };
  const cacheEntries = [];
  const ts = bundle.translationState;
  if (ts && ts.available && Array.isArray(ts.cacheBundles)) {
    for (const pack of ts.cacheBundles) {
      for (const ent of pack.entries || []) {
        cacheEntries.push({
          storageKey: pack.storageKey,
          keyingStrategy: pack.keyingStrategy,
          matchBy: ent.matchKeyType === "cueId" ? "cueId" : "cleanText",
          cueId: ent.cueId || null,
          orig: ent.orig,
          trans: ent.trans
        });
      }
    }
  }
  return { dump, cacheEntries, settings: ts && ts.settingsPublic };
}

function pickTrack(dump, labelHint) {
  if (!dump || !Array.isArray(dump.tracks)) return null;
  if (labelHint) {
    const hit = dump.tracks.find(
      (t) => (t.label || "").toLowerCase().includes(labelHint.toLowerCase())
    );
    if (hit) return hit;
  }
  const en = dump.tracks.find((t) =>
    (t.label || "").toLowerCase().includes("american english")
  );
  if (en) return en;
  return dump.tracks.find((t) => t.kind === "subtitles" || t.kind === "captions") || dump.tracks[0];
}

function flattenCacheEntries(cacheJson) {
  if (!cacheJson || typeof cacheJson !== "object") return [];
  const skip = new Set([...spCache.cachePayloadEntryKeys(), "__format", "lines"]);
  const out = [];
  if (cacheJson.__format === "cue_v1" && cacheJson.lines) {
    for (const [cueId, entry] of Object.entries(cacheJson.lines)) {
      if (!entry || typeof entry !== "object") continue;
      out.push({
        matchBy: "cueId",
        cueId,
        orig: entry.orig || "",
        trans: entry.trans || ""
      });
    }
    return out;
  }
  for (const [orig, trans] of Object.entries(cacheJson)) {
    if (skip.has(orig)) continue;
    if (typeof trans !== "string") continue;
    out.push({ matchBy: "cleanText", orig, trans });
  }
  return out;
}

function attachTranslations(cues, cacheEntries) {
  return cues.map((cue) => {
    const meta = content.cueLineMeta({
      id: cue.id,
      text: cue.text,
      voice: cue.voice,
      startTime: cue.start,
      endTime: cue.end
    });
    let trans = null;
    let cacheMatch = null;
    for (const row of cacheEntries) {
      if (row.matchBy === "cueId" && row.cueId && row.cueId === meta.cueId) {
        trans = row.trans;
        cacheMatch = "cueId";
        break;
      }
      if (row.matchBy === "cleanText" && row.orig === meta.text) {
        trans = row.trans;
        cacheMatch = "cleanText";
        break;
      }
    }
    return {
      ...cue,
      cleanText: meta.text,
      speaker: meta.speaker,
      translationText: meta.translationText,
      trans,
      cacheMatch
    };
  });
}

function speakerStats(rows) {
  let voice = 0;
  let vTag = 0;
  let resolved = 0;
  let multiV = 0;
  for (const row of rows) {
    if (row.voice) voice++;
    if (row.vTags && row.vTags.length > 0) vTag++;
    if (row.vTags && row.vTags.length > 1) multiV++;
    if (row.speaker) resolved++;
  }
  const n = rows.length || 1;
  return {
    total: rows.length,
    voicePct: Math.round((voice / n) * 1000) / 10,
    vTagPct: Math.round((vTag / n) * 1000) / 10,
    speakerResolvedPct: Math.round((resolved / n) * 1000) / 10,
    multiVTags: multiV
  };
}

/** 既知の視聴例（全文公式ダンプでなくても突合可能） */
const KNOWN_ISSUES = [
  {
    id: "s1e11-wendy-stan-you-know",
    timeHint: "34.8-36",
    origPrefixes: ["Stan, you know"],
    userSpeaker: "映像確認=ウェンディ（推定）",
    knownBad: "なぁスタン",
    knownGood: "スタン、あのね",
    issue: "一人称/呼びかけ（話者不明プロンプト適用後）"
  },
  {
    id: "s1e11-cruise",
    origExact: ["We should go on a cruise or something."],
    knownBad: "オレたち、クルーズにでも行こうぜ。",
    knownGood: "クルーズにでも行こうよ。",
    issue: "話者不明+旧キャッシュの一人称"
  },
  {
    id: "s1e11-stan-present-best",
    origExact: ["See? She liked my present the best!"],
    userSpeaker: "映像確認=スタン（推定）",
    knownBad: "ほらね？あたしのプレゼントが一番だってさ！",
    issue: "女性一人称の誤付与（話者メタなし）"
  }
];

function matchKnown(row) {
  const hits = [];
  for (const spec of KNOWN_ISSUES) {
    if (spec.origExact && spec.origExact.includes(row.cleanText)) hits.push(spec);
    else if (
      spec.origPrefixes &&
      spec.origPrefixes.some((p) => row.cleanText.startsWith(p))
    ) {
      hits.push(spec);
    }
  }
  return hits;
}

function main() {
  const opts = parseArgs(process.argv);
  if (!opts.cues && !opts.bundle) {
    console.error(
      "Usage: node tools/analyze_cue_export.mjs --bundle <analysis.json> | --cues <dump.json> [--cache cache.json]"
    );
    process.exit(1);
  }
  let dump;
  let cacheEntries = [];
  let settingsPublic = null;
  let collection = null;

  if (opts.bundle) {
    const bundle = JSON.parse(fs.readFileSync(opts.bundle, "utf8"));
    const norm = normalizeBundle(bundle);
    if (!norm) {
      console.error("Unsupported bundle schema");
      process.exit(1);
    }
    dump = norm.dump;
    cacheEntries = norm.cacheEntries;
    settingsPublic = norm.settings;
    collection = bundle.collection || null;
  } else {
    dump = JSON.parse(fs.readFileSync(opts.cues, "utf8"));
    if (opts.cache) {
      cacheEntries = flattenCacheEntries(JSON.parse(fs.readFileSync(opts.cache, "utf8")));
    }
  }

  const track = pickTrack(dump, opts.trackLabel);
  if (!track) {
    console.error("No track in dump");
    process.exit(1);
  }

  const rows = attachTranslations(track.cues || [], cacheEntries);
  const stats = speakerStats(rows);

  console.log("=== South Park cue analysis (local) ===");
  console.log("episodePath:", dump.episodePath || "(unknown)");
  console.log("track:", track.label || track.kind, "cues:", stats.total);
  if (collection) {
    console.log("collection:", collection);
  }
  console.log("speakerStats:", stats);
  console.log("translationRevision (repo constant):", spCache.TRANSLATION_REVISION);
  if (settingsPublic) console.log("settingsPublic (from bundle):", settingsPublic);
  if (cacheEntries.length === 0) console.log("cache: (none in bundle — translations unmatched)");
  else console.log("cacheEntries:", cacheEntries.length);

  const knownRows = rows.filter((r) => matchKnown(r).length > 0);
  console.log("\n--- known-issue crosswalk (partial) ---");
  if (knownRows.length === 0) {
    console.log("(no rows matched known-issue catalog in this dump)");
    for (const spec of KNOWN_ISSUES) {
      console.log(`- ${spec.id}: orig not in dump (未同梱)`);
    }
  } else {
    for (const row of knownRows) {
      const specs = matchKnown(row);
      console.log({
        start: row.start,
        orig: row.cleanText.slice(0, 72),
        speaker: row.speaker,
        voice: row.voice,
        vTags: row.vTags,
        trans: row.trans,
        specs: specs.map((s) => s.id)
      });
    }
  }

  console.log("\n--- regression sightings ---");
  for (const sighting of regression.FIRST_PERSON_REGRESSION_SIGHTINGS) {
    console.log(`- ${sighting.id}: modelReverify=${sighting.modelReverifyStatus}`);
  }
}

main();
