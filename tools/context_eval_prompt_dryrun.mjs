#!/usr/bin/env node
/**
 * 評価用プロンプトのオフライン組み立て（API 呼び出しなし）
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} }
  },
  storage: { local: { get: async () => ({}), set: async () => {} } }
};

const bg = require(path.join(root, "background.js"));
const plan = require(path.join(root, "context_translation_plan.js"));
const corpus = JSON.parse(
  fs.readFileSync(path.join(root, "local-analysis/context_eval_corpus_s1e11.json"), "utf8")
);
const report = JSON.parse(
  fs.readFileSync(path.join(root, "local-analysis/s1e11_cues_report.json"), "utf8")
);

const STYLE = "kotera";
const spGemini = require(path.join(root, "gemini_model_selector.js"));
const MODEL = spGemini.DEFAULT_CANDIDATE_ID;

const ordered = (report.enrichedCues || []).map((c) => ({
  id: c.id,
  start: c.start,
  end: c.end,
  text: c.text || "",
  voice: c.voice
}));

const byId = new Map(ordered.map((c) => [c.id, c]));

function buildSystemPrompt(style) {
  const chunks = [];
  if (style === "kotera") {
    chunks.push(
      bg.KOTERA_PURPOSE,
      bg.KOTERA_ACCURACY,
      bg.KOTERA_CHARACTER_VOICE,
      bg.UNKNOWN_SPEAKER_RULES,
      bg.KOTERA_OUTPUT_NOTE,
      bg.PROPER_NOUN_GLOSSARY
    );
  }
  return `あなたは米アニメ「サウスパーク (South Park)」のプロの日本語翻訳家です。
劇中のフィクション台詞として、英語字幕リストを生き生きとした日本語の台詞に翻訳してください。

【kotera：日本版吹替風（翻訳：小寺陽子、監修：クリスチャン・ストームズ、演出：桑原あつしを参考。全セリフの公式準拠を保証しない）】

${chunks.join("\n\n")}

【最重要ルール】
- 出力は JSON 配列: [{"requestId":"(入力の requestId と同一)","text":"訳文"}, ...] のみ。
- requestId は入力どおり返す。新規生成・変更・省略はしない。
- 要素の結合や分割は絶対に行わず、入力N件に対して必ず出力N件を返してください。
- 出力はJSON配列のみとし、前後に解説等は含めないでください。
- 参照文脈ブロックの台詞は翻訳しない。出力配列は【翻訳対象】と同じ件数・同じ requestId のみ。`;
}

function lineMeta(cue, requestId) {
  return {
    id: cue.id,
    requestId,
    speaker: null,
    speakerSource: null,
    multiSpeaker: false,
    start: cue.start,
    end: cue.end
  };
}

function buildUserPrompt(systemPrompt, cue, ctxOn, requestId) {
  const text = cue.text;
  const meta = lineMeta(cue, requestId);
  const includeProfiles = bg.speechProfileApplies("gemini", STYLE);
  let ctxPackets = null;
  if (ctxOn) {
    const packet = plan.buildContextPacket(
      { id: cue.id, text: cue.text, start: cue.start, end: cue.end },
      ordered
    );
    ctxPackets = packet ? [packet] : [null];
  }
  return bg.buildTranslationPrompt(
    systemPrompt,
    [text],
    [meta],
    includeProfiles,
    true,
    ctxPackets
  );
}

const systemPrompt = buildSystemPrompt(STYLE);
const systemChars = systemPrompt.length;

function evalRows(split) {
  return corpus[split].map((row, idx) => {
    const cue = byId.get(row.targetCueId);
    if (!cue) throw new Error(`missing cue ${row.targetCueId}`);
    const ridOff = `eval-${split}-${idx}-off`;
    const ridOn = `eval-${split}-${idx}-on`;
    const promptOff = buildUserPrompt(systemPrompt, cue, false, ridOff);
    const promptOn = buildUserPrompt(systemPrompt, cue, true, ridOn);
    const packet = plan.buildContextPacket(
      { id: cue.id, text: cue.text, start: cue.start, end: cue.end },
      ordered
    );
    const fp = packet ? plan.buildContextCacheFingerprint(packet) : "";
    return {
      split,
      category: row.category,
      targetCueId: row.targetCueId,
      start: cue.start,
      end: cue.end,
      targetText: cue.text,
      contextFingerprint: fp,
      contextLines: (packet && packet.context) || [],
      off: {
        requestId: ridOff,
        promptChars: promptOff.length,
        totalInputChars: systemChars + promptOff.length,
        contextBlock: ""
      },
      on: {
        requestId: ridOn,
        promptChars: promptOn.length,
        totalInputChars: systemChars + promptOn.length,
        contextBlock: bg.formatContextReferenceBlock(packet ? [packet] : [null], [lineMeta(cue, ridOn)])
      }
    };
  });
}

const rows = [...evalRows("tuning"), ...evalRows("holdout")];
const summary = {
  provider: "Google Gemini API",
  endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
  engine: "gemini",
  modelId: MODEL,
  style: STYLE,
  systemPromptChars: systemChars,
  generationConfig: {
    temperature: 0.6,
    responseMimeType: "application/json",
    maxOutputTokens: "(API デフォルト; コード未指定)"
  },
  rows,
  totals: {
    callsPlanned: rows.length * 2,
    sumTotalInputCharsOff: rows.reduce((s, r) => s + r.off.totalInputChars, 0),
    sumTotalInputCharsOn: rows.reduce((s, r) => s + r.on.totalInputChars, 0),
    sumPromptDeltaOnMinusOff: rows.reduce((s, r) => s + (r.on.promptChars - r.off.promptChars), 0)
  }
};

const outPath = path.join(root, "local-analysis/context_eval_prompt_dryrun_v1.json");
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
console.log(
  `Wrote ${outPath} | calls=${summary.totals.callsPlanned} systemChars=${systemChars}`
);
