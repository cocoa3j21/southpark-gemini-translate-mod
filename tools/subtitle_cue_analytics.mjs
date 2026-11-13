/**
 * cues-only / analysis バンドルの本文解析（本番とは分離）。
 * 有料 API なし。元の hasDialogueDash 等は上書きしない。
 */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const content = require(path.join(__dirname, "..", "content.js"));
const bg = require(path.join(__dirname, "..", "background.js"));

/** 本番 extractSpeaker が使うのは <v> のみ。角括弧は別集計。 */
const PROFILE_SPEAKERS = new Set(
  Object.keys(bg.SPEECH_PROFILES || {}).map((n) => n.toLowerCase())
);

/** このエピソード観測＋プロファイルからの人物角括弧許可（未知は人物にしない） */
const BRACKET_CHARACTER_ALLOWLIST = new Set([
  ...PROFILE_SPEAKERS,
  "tom",
  "mr. garrison",
  "ms. ellen",
  "chef",
  "ms. crabtree",
  "principal victoria",
  "satan",
  "officer barbrady",
  "wendy",
  "stan",
  "kyle",
  "cartman",
  "kenny",
  "butters",
  "sharon",
  "sheila",
  "randy",
  "ike",
  "jimbo",
  "ned",
  "pip",
  "bebe",
  "red",
  "token",
  "clyde",
  "tweek",
  "craig"
]);

const BRACKET_SFX_PATTERN =
  /^(?:gasps?|vomits?|groans?|sighs?|laughs?|applause|music|thud|door closes|school bell rings|imitating\b|teacher\b|\[.*\])/i;

function normalizeBracketLabel(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function extractSquareBrackets(text) {
  const out = [];
  if (typeof text !== "string") return out;
  const re = /\[([^\]]+)\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({ full: `[${m[1]}]`, inner: m[1].trim() });
  }
  return out;
}

function classifyBracket(inner) {
  const norm = normalizeBracketLabel(inner);
  if (!norm) return "empty";
  if (BRACKET_CHARACTER_ALLOWLIST.has(norm)) return "character_label";
  // 「Kenny mumbles」等: 角括弧内に話者名＋動作（許可名のときのみ）
  for (const name of BRACKET_CHARACTER_ALLOWLIST) {
    if (norm === name || norm.startsWith(name + " ")) return "character_action";
  }
  if (BRACKET_SFX_PATTERN.test(norm) || /^[a-z]/.test(inner.trim())) {
    return "sfx_or_stage";
  }
  return "unknown_bracket";
}

function bracketStatsForCue(text) {
  const brackets = extractSquareBrackets(text);
  const byClass = {
    character_label: [],
    character_action: [],
    sfx_or_stage: [],
    unknown_bracket: [],
    empty: []
  };
  for (const b of brackets) {
    const c = classifyBracket(b.inner);
    byClass[c].push(b);
  }
  return { brackets, byClass };
}

/** 取得補助 v1（ダンプ時）の判定 — 調査用にそのまま再現 */
function hasDialogueDash_dump_v1(text) {
  return /^[-–—－]\s/m.test((text || "").replace(/<[^>]+>/g, " "));
}

/** 本番 lineHasDialoguePrefix と同型（行頭ハイフン＋任意空白＋非空白） */
function hasDialogueDash_production_like(text) {
  const plain = (text || "").replace(/<[^>]+>/g, " ");
  const lines = plain.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.some((line) => content.lineHasDialoguePrefix(line));
}

function productionSpeakerForCue(cue) {
  return content.extractSpeaker(cue.text, cue.voice ?? null);
}

function productionSpeakerSwitch(cue) {
  const utter = content.cueUtteranceInfo(cue.text || "");
  return content.cueHasConfirmedSpeakerSwitch(cue.text || "", utter);
}

function pickSubtitleTrack(bundle) {
  const tracks = bundle.tracks || [];
  const en = tracks.find((t) =>
    (t.label || "").toLowerCase().includes("american english")
  );
  return en || tracks.find((t) => t.kind === "subtitles") || tracks[0];
}

function detectSpanningSentences(cues) {
  const spans = [];
  for (let i = 0; i < cues.length - 1; i++) {
    const a = cues[i];
    const b = cues[i + 1];
    const ta = (a.text || "").replace(/\s+/g, " ").trim();
    const tb = (b.text || "").replace(/\s+/g, " ").trim();
    if (!ta || !tb) continue;
    const endsMid =
      /[,;:\-–—]$/.test(ta.replace(/\n/g, " ").trim()) ||
      (!/[.!?]"?$/.test(ta.replace(/\n.*$/, "")) && tb[0] === tb[0].toLowerCase());
    const gap = (b.start ?? 0) - (a.end ?? 0);
    if (endsMid && gap < 0.05) {
      spans.push({
        startA: a.start,
        endB: b.end,
        gapSec: gap,
        textA: (a.text || "").slice(0, 80),
        textB: (b.text || "").slice(0, 80)
      });
    }
  }
  return spans;
}

function findByTextFragment(cues, fragment) {
  return cues.filter((c) => (c.text || "").includes(fragment));
}

export function analyzeCueBundle(bundle) {
  const track = pickSubtitleTrack(bundle);
  const cues = track?.cues || [];
  const collection = bundle.collection || {};

  let dumpTrue = 0;
  let prodTrue = 0;
  let mismatch = 0;
  const dashExamples = [];
  const bracketSummary = {
    cuesWithAnyBracket: 0,
    cuesWithCharacterLabel: 0,
    cuesWithSfx: 0,
    cuesWithUnknownBracket: 0,
    characterLabelTokens: new Map(),
    unknownTokens: new Map()
  };

  const enriched = cues.map((cue) => {
    const brackets = bracketStatsForCue(cue.text);
    const hDump = hasDialogueDash_dump_v1(cue.text);
    const hProd = hasDialogueDash_production_like(cue.text);
    if (hDump) dumpTrue++;
    if (hProd) prodTrue++;
    if (hDump !== hProd) {
      mismatch++;
      if (dashExamples.length < 5) {
        dashExamples.push({
          start: cue.start,
          hasDialogueDash_stored: cue.hasDialogueDash,
          hasDialogueDash_dump_v1: hDump,
          hasDialogueDash_production_like: hProd,
          text: (cue.text || "").slice(0, 120)
        });
      }
    }
    if (brackets.brackets.length > 0) bracketSummary.cuesWithAnyBracket++;
    if (brackets.byClass.character_label.length > 0) {
      bracketSummary.cuesWithCharacterLabel++;
      for (const b of brackets.byClass.character_label) {
        const k = b.inner;
        bracketSummary.characterLabelTokens.set(
          k,
          (bracketSummary.characterLabelTokens.get(k) || 0) + 1
        );
      }
    }
    if (brackets.byClass.sfx_or_stage.length > 0) bracketSummary.cuesWithSfx++;
    if (brackets.byClass.unknown_bracket.length > 0) {
      bracketSummary.cuesWithUnknownBracket++;
      for (const b of brackets.byClass.unknown_bracket) {
        bracketSummary.unknownTokens.set(
          b.inner,
          (bracketSummary.unknownTokens.get(b.inner) || 0) + 1
        );
      }
    }

    return {
      ...cue,
      analysis: {
        bracketStats: brackets,
        hasDialogueDash_dump_v1: hDump,
        hasDialogueDash_production_like: hProd,
        productionSpeaker: productionSpeakerForCue(cue),
        productionSpeakerSwitch: productionSpeakerSwitch(cue)
      }
    };
  });

  const speakerResolved = enriched.filter((c) => c.analysis.productionSpeaker).length;
  const speakerSwitch = enriched.filter((c) => c.analysis.productionSpeakerSwitch).length;

  const spanning = detectSpanningSentences(cues);
  const dudeCues = findByTextFragment(cues, "ude"); // dude + Ms. Ellen, dude
  const dudeCues2 = cues.filter((c) => /\bdude\b/i.test(c.text || ""));
  const dashMulti = enriched.filter((c) => c.analysis.hasDialogueDash_production_like);
  const present = cues.filter((c) => (c.text || "").includes("present") && (c.text || "").includes("best"));

  return {
    schema: "sp_cue_analysis_report_v1",
    sourceSchema: bundle.schema,
    episodePath: bundle.episodePath,
    collection,
    cueCount: cues.length,
    dashRecount: {
      storedAllFalse: cues.every((c) => !c.hasDialogueDash),
      dump_v1_true: dumpTrue,
      production_like_true: prodTrue,
      dump_vs_production_mismatch: mismatch,
      causeNote:
        "dump v1 は /^[-–—－]\\s/m（ハイフン直後に空白必須）。本番 lineHasDialoguePrefix は /^[-–—－]\\s*\\S/（空白なし -You 可）。"
    },
    bracketRecount: {
      ...bracketSummary,
      characterLabelTokens: Object.fromEntries(bracketSummary.characterLabelTokens),
      unknownTokens: Object.fromEntries(bracketSummary.unknownTokens),
      productionUsesBracketsForSpeaker: false,
      note: "extractSpeaker は <v> と cue.voice のみ。角括弧 [Tom] は話者確定に未使用。"
    },
    productionReadOnly: {
      speakerResolvedCount: speakerResolved,
      speakerSwitchCueCount: speakerSwitch,
      voiceNonNull: cues.filter((c) => c.voice).length,
      vTagsNonEmpty: cues.filter((c) => c.vTags && c.vTags.length).length
    },
    examples: {
      spanningSentences: spanning.slice(0, 15),
      spanningTotal: spanning.length,
      dudeCues: dudeCues2.map((c) => ({
        start: c.start,
        end: c.end,
        text: c.text
      })),
      dashSpeakerSwitchCues: dashMulti.slice(0, 12).map((c) => ({
        start: c.start,
        text: c.text,
        productionSpeakerSwitch: c.analysis.productionSpeakerSwitch
      })),
      presentCue: present.map((c) => ({
        start: c.start,
        end: c.end,
        text: c.text,
        productionSpeaker: content.extractSpeaker(c.text, c.voice)
      })),
      characterBracketCues: enriched
        .filter((c) => c.analysis.bracketStats.byClass.character_label.length > 0)
        .map((c) => ({
          start: c.start,
          labels: c.analysis.bracketStats.byClass.character_label.map((b) => b.inner),
          productionSpeaker: c.analysis.productionSpeaker,
          text: c.text
        }))
    },
    enrichedCues: enriched
  };
}
