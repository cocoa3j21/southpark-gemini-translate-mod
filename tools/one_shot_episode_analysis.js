/**
 * 1回実行で「本家 cue スナップショット + 既存訳（参照可能な場合）」を JSON ダウンロード。
 *
 * 【重要】ページの通常コンソールでは chrome.storage にアクセスできません。
 * DevTools → Console → コンテキストで拡張の content script（当該タブ）を選んでから、
 * 本ファイル全文を貼って Enter を1回。
 *
 * - 本番の翻訳・表示・プリフェッチには触れない（読み取りのみ）
 * - API キー・トークン・Cookie は出力しない
 * - 自動シーク・大量取得はしない
 */
(function spOneShotEpisodeAnalysis() {
  const SCHEMA = "sp_episode_analysis_bundle_v1";
  const SECRET_KEYS = new Set([
    "gemini_key",
    "deepl_auth",
    "apiKey",
    "token",
    "password",
    "cookie"
  ]);

  function vTagsIn(text) {
    const out = [];
    if (typeof text !== "string") return out;
    const re = /<v(?:\.[^>\s]+)?\s+([^>]+?)>/gi;
    let m;
    while ((m = re.exec(text)) !== null && out.length < 8) {
      out.push(String(m[1]).trim());
    }
    return out;
  }

  function summarizeCues(cues) {
    if (!cues || cues.length === 0) {
      return { count: 0, firstStart: null, lastEnd: null };
    }
    let firstStart = Infinity;
    let lastEnd = -Infinity;
    for (const cue of cues) {
      if (typeof cue.start === "number" && cue.start < firstStart) firstStart = cue.start;
      if (typeof cue.end === "number" && cue.end > lastEnd) lastEnd = cue.end;
    }
    return {
      count: cues.length,
      firstStart: Number.isFinite(firstStart) ? firstStart : null,
      lastEnd: Number.isFinite(lastEnd) ? lastEnd : null
    };
  }

  function dumpTracks(video) {
    const tracks = [];
    if (!video || !video.textTracks) return tracks;
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      const cues = [];
      if (track.cues) {
        for (let c = 0; c < track.cues.length; c++) {
          const cue = track.cues[c];
          cues.push({
            id: cue.id || null,
            start: typeof cue.startTime === "number" ? cue.startTime : null,
            end: typeof cue.endTime === "number" ? cue.endTime : null,
            text: typeof cue.text === "string" ? cue.text : "",
            voice: typeof cue.voice === "string" ? cue.voice : null,
            vTags: vTagsIn(cue.text),
            hasLineBreak: /\n|<br/i.test(cue.text || ""),
            // 本番 lineHasDialoguePrefix と同型（行単位）。旧判定 /^[-–—－]\s/m は空白必須で取りこぼしあり。
          hasDialogueDash: (function (raw) {
            const plain = (raw || "").replace(/<[^>]+>/g, " ");
            const lines = plain.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            return lines.some((line) => /^[-–—－]\s*\S/.test(line));
          })(cue.text)
          });
        }
      }
      const stats = summarizeCues(cues);
      tracks.push({
        index: i,
        kind: track.kind || null,
        label: track.label || null,
        language: track.language || null,
        mode: track.mode || null,
        cueCount: stats.count,
        timeRange: {
          firstStart: stats.firstStart,
          lastEnd: stats.lastEnd
        },
        cues
      });
    }
    return tracks;
  }

  function pickPrimaryTrack(tracks) {
    if (!tracks || tracks.length === 0) return null;
    const en = tracks.find((t) =>
      (t.label || "").toLowerCase().includes("american english")
    );
    if (en) return en;
    return (
      tracks.find((t) => t.kind === "subtitles" || t.kind === "captions") ||
      tracks[0]
    );
  }

  function redactSettings(raw) {
    const pub = {};
    if (!raw || typeof raw !== "object") return pub;
    const allow = [
      "engine",
      "style",
      "gemini_model",
      "deepl_type",
      "display_mode",
      "font_size",
      "mask_kenny_mumble",
      "sp_diag"
    ];
    for (const key of allow) {
      if (raw[key] !== undefined) pub[key] = raw[key];
    }
    return pub;
  }

  function cacheKeyingStrategy(payload) {
    if (payload && payload.__format === "cue_v1" && payload.lines) return "cue_id_map";
    return "clean_text_key";
  }

  function flattenCacheForCorrelation(storageKey, payload) {
    if (!payload || typeof payload !== "object") {
      return { storageKey, entries: [], correlationMeta: null, keyingStrategy: "unknown" };
    }
    const correlationMeta = {
      __revision: payload.__revision ?? null,
      __engine: payload.__engine ?? null,
      __model: payload.__model ?? null
    };
    const strategy = cacheKeyingStrategy(payload);
    const entries = [];
    const skip = new Set(["__revision", "__engine", "__model", "__format", "lines"]);
    if (strategy === "cue_id_map" && payload.lines) {
      for (const [cueId, row] of Object.entries(payload.lines)) {
        if (!row || typeof row !== "object") continue;
        entries.push({
          matchKeyType: "cueId",
          cueId,
          orig: typeof row.orig === "string" ? row.orig : "",
          trans: typeof row.trans === "string" ? row.trans : ""
        });
      }
    } else {
      for (const [orig, trans] of Object.entries(payload)) {
        if (skip.has(orig)) continue;
        if (typeof trans !== "string") continue;
        entries.push({
          matchKeyType: "cleanText",
          cueId: null,
          orig,
          trans
        });
      }
    }
    return { storageKey, correlationMeta, keyingStrategy: strategy, entries };
  }

  function buildCollectionReport(video, primaryTrack, executionContext) {
    const duration =
      video && typeof video.duration === "number" && Number.isFinite(video.duration)
        ? video.duration
        : null;
    const range = primaryTrack
      ? primaryTrack.timeRange
      : { firstStart: null, lastEnd: null };
    return {
      method: "one_shot_content_script_readonly",
      executionContext,
      capturedAt: new Date().toISOString(),
      videoDurationSec: duration,
      primaryTrackLabel: primaryTrack ? primaryTrack.label || primaryTrack.kind : null,
      cueCount: primaryTrack ? primaryTrack.cueCount : 0,
      firstCueStartSec: range.firstStart,
      lastCueEndSec: range.lastEnd,
      fullEpisodeTextVerified: false,
      completenessNotes: [
        "スナップショット時点の track.cues のみ。ブラウザが未ロードの cue は含まれない。",
        "最終 cue の終了が動画末尾付近でも、途中欠落がないとは断定しない。",
        "自動シーク・一括スキャンは行っていない。"
      ]
    };
  }

  function downloadJson(filename, obj) {
    const json = JSON.stringify(obj, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 500);
    console.info("[sp-analysis] downloaded:", filename, "(" + json.length + " bytes)");
    return json;
  }

  const video = document.querySelector("video");
  if (!video || !video.textTracks) {
    console.error(
      "[sp-analysis] video / textTracks がありません。エピソードを再生し字幕トラック読込後に再実行してください。"
    );
    return;
  }

  const tracks = dumpTracks(video);
  const primaryTrack = pickPrimaryTrack(tracks);
  const hasChromeStorage =
    typeof chrome !== "undefined" &&
    chrome.storage &&
    chrome.storage.local &&
    typeof chrome.storage.local.get === "function";

  const executionContext = hasChromeStorage ? "extension_content_script" : "page_console_fallback";

  const base = {
    schema: SCHEMA,
    episodePath: location.pathname,
    href: location.href,
    collection: buildCollectionReport(video, primaryTrack, executionContext),
    tracks
  };

  if (!hasChromeStorage) {
    base.translationState = {
      available: false,
      reason:
        "chrome.storage 不可（DevTools のコンソール文脈がページ側）。拡張 content script を選び直して再実行してください。",
      settingsPublic: null,
      cacheBundles: []
    };
    const name =
      "sp-analysis-cues-only-" +
      location.pathname.replace(/\//g, "_").slice(0, 48) +
      "-" +
      Date.now() +
      ".json";
    downloadJson(name, base);
    console.warn("[sp-analysis]", base.translationState.reason);
    return base;
  }

  chrome.storage.local.get(null, (all) => {
    if (chrome.runtime && chrome.runtime.lastError) {
      console.warn("[sp-analysis] storage:", chrome.runtime.lastError.message);
    }
    const data = all || {};
    const pathEnc = encodeURIComponent(location.pathname);
    const cacheKeys = Object.keys(data).filter(
      (k) => k.startsWith("sp_cache_") && k.includes(pathEnc)
    );
    const settings = redactSettings(data);
    const cacheBundles = cacheKeys.map((k) =>
      flattenCacheForCorrelation(k, data[k])
    );

    base.translationState = {
      available: true,
      settingsPublic: settings,
      cacheBundles,
      cacheNote: {
        correlationFields: ["storageKey", "correlationMeta.__revision", "__engine", "__model"],
        runtimeLookupKeys: {
          kotera_flat: "cleanText(cue) → translatedMap（実装）",
          simple_cue: "cueId → translatedCueMap（style=simple 時）"
        },
        secretsExcluded: Array.from(SECRET_KEYS)
      }
    };

    const name =
      "sp-analysis-" +
      location.pathname.replace(/\//g, "_").slice(0, 48) +
      "-" +
      Date.now() +
      ".json";
    downloadJson(name, base);
    console.info(
      "[sp-analysis] tracks:",
      tracks.map((t) => `${t.label || t.kind} (${t.cueCount})`).join("; "),
      "| cache keys:",
      cacheKeys.length
    );
    return base;
  });
})();
