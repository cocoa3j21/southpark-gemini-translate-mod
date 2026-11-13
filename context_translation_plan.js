/**
 * 文脈付き翻訳：パケット組み立て・上限・fingerprint（content / background 共通）
 */
(function (root) {
  const CONTEXT_PLAN_REVISION = 1;

  const DEFAULT_LIMITS = {
    maxContextCues: 4,
    maxContextChars: 600,
    maxWaitForFutureCueMs: 0,
    maxLookbackSec: 45,
    maxLookaheadSec: 12
  };

  const CONTEXT_LINE_ROLES = Object.freeze({
    TARGET: "target",
    PRIOR: "prior",
    FOLLOWING: "following",
    ANAPHORA_HINT: "anaphora_hint"
  });

  /**
   * @param {object} cue - { id, text, start, end, voice?, vTags? }
   */
  function normalizeContextCue(cue) {
    if (!cue) return null;
    const cueId = cue.id != null ? cue.id : cue.cueId;
    if (!cueId) return null;
    return {
      cueId: String(cueId),
      start: typeof cue.start === "number" ? cue.start : null,
      end: typeof cue.end === "number" ? cue.end : null,
      text: typeof cue.text === "string" ? cue.text : "",
      role: CONTEXT_LINE_ROLES.TARGET
    };
  }

  function contextTextLength(lines) {
    if (!Array.isArray(lines)) return 0;
    return lines.reduce((sum, row) => sum + (row.text ? row.text.length : 0), 0);
  }

  /**
   * 動画 textTracks から時刻順 cue 一覧（再生位置はキーに使わない）
   */
  function collectOrderedCuesFromVideo(video) {
    if (!video || !video.textTracks) return [];
    const list = [];
    for (let t = 0; t < video.textTracks.length; t++) {
      const track = video.textTracks[t];
      if (!track || !track.cues) continue;
      const cues = track.cues;
      const len = typeof cues.length === "number" ? cues.length : 0;
      for (let c = 0; c < len; c++) {
        const cue = cues[c];
        if (!cue) continue;
        list.push({
          id: cue.id,
          text: typeof cue.text === "string" ? cue.text : "",
          start: typeof cue.startTime === "number" ? cue.startTime : null,
          end: typeof cue.endTime === "number" ? cue.endTime : null,
          voice: cue.voice || null
        });
      }
    }
    list.sort((a, b) => {
      const as = typeof a.start === "number" ? a.start : 0;
      const bs = typeof b.start === "number" ? b.start : 0;
      return as - bs;
    });
    return list;
  }

  /**
   * 対象 cue 前後から文脈行を構築（未取得の後続は待たない）
   */
  function buildContextPacket(targetCue, orderedCues, options = {}) {
    const limits = { ...DEFAULT_LIMITS, ...options };
    const target = normalizeContextCue(targetCue);
    if (!target) return null;

    const list = Array.isArray(orderedCues) ? orderedCues.filter((c) => c && (c.id || c.cueId)) : [];
    const idx = list.findIndex((c) => String(c.id || c.cueId) === target.cueId);
    const contextLines = [];
    const targetStart = target.start;

    if (idx >= 0) {
      for (let i = idx - 1; i >= 0 && contextLines.length < limits.maxContextCues; i--) {
        const c = list[i];
        const start = typeof c.start === "number" ? c.start : null;
        if (targetStart != null && start != null && targetStart - start > limits.maxLookbackSec) break;
        contextLines.unshift({
          cueId: String(c.id || c.cueId),
          start,
          end: typeof c.end === "number" ? c.end : null,
          text: c.text || "",
          role: CONTEXT_LINE_ROLES.PRIOR,
          speakerConfirmed: !!c.voice
        });
      }
      for (let j = idx + 1; j < list.length && contextLines.length < limits.maxContextCues * 2; j++) {
        const c = list[j];
        const start = typeof c.start === "number" ? c.start : null;
        if (targetStart != null && start != null && start - targetStart > limits.maxLookaheadSec) break;
        contextLines.push({
          cueId: String(c.id || c.cueId),
          start,
          end: typeof c.end === "number" ? c.end : null,
          text: c.text || "",
          role: CONTEXT_LINE_ROLES.FOLLOWING,
          speakerConfirmed: !!c.voice
        });
        if (contextLines.filter((row) => row.role === CONTEXT_LINE_ROLES.FOLLOWING).length >= limits.maxContextCues) {
          break;
        }
      }
    }

    let trimmed = contextLines.slice();
    while (trimmed.length > 0 && contextTextLength(trimmed) > limits.maxContextChars) {
      const following = trimmed.filter((r) => r.role === CONTEXT_LINE_ROLES.FOLLOWING);
      const prior = trimmed.filter((r) => r.role === CONTEXT_LINE_ROLES.PRIOR);
      if (following.length > 0) {
        trimmed = trimmed.filter((r) => r.cueId !== following[following.length - 1].cueId);
      } else if (prior.length > 0) {
        trimmed = trimmed.filter((r) => r.cueId !== prior[0].cueId);
      } else {
        break;
      }
    }

    return {
      planRevision: CONTEXT_PLAN_REVISION,
      target,
      context: trimmed,
      limits,
      outputContract: {
        unit: "target_cue_id",
        emitOnlyTargetIds: true,
        prohibitContextVerbatimInOutput: true
      }
    };
  }

  /**
   * 実際に送った文脈 cueId・役割のみ（再生時刻は含めない）
   */
  function buildContextCacheFingerprint(packet) {
    if (!packet || !packet.target) return "";
    const ctx = (packet.context || [])
      .map((row) => `${row.cueId}:${row.role}`)
      .join("|");
    return `ctxp${packet.planRevision}:${packet.target.cueId}:${ctx}`;
  }

  function buildContextAwareDedupeSuffix(fingerprints) {
    if (!Array.isArray(fingerprints) || fingerprints.length === 0) return ":ctx:off";
    const fp = fingerprints.map((f) => (f == null ? "" : String(f))).join("\u0004");
    return `:ctx:${fp}`;
  }

  function parseContextCacheFingerprint(fp) {
    const s = fp == null ? "" : String(fp);
    if (!s.startsWith("ctxp")) return null;
    const firstColon = s.indexOf(":");
    const secondColon = s.indexOf(":", firstColon + 1);
    if (firstColon < 0 || secondColon < 0) return null;
    const planRevision = s.slice(0, firstColon);
    const targetCueId = s.slice(firstColon + 1, secondColon);
    const ctx = s.slice(secondColon + 1);
    const segments = ctx
      ? ctx.split("|").filter(Boolean).map((part) => {
        const ci = part.lastIndexOf(":");
        if (ci <= 0) return { cueId: part, role: "", raw: part };
        return {
          cueId: part.slice(0, ci),
          role: part.slice(ci + 1),
          raw: part
        };
      })
      : [];
    return { planRevision, targetCueId, segments };
  }

  function splitFingerprintPriorFollowing(fp) {
    const parsed = parseContextCacheFingerprint(fp);
    if (!parsed) return null;
    const priors = [];
    const followings = [];
    for (const seg of parsed.segments) {
      const token = `${seg.cueId}:${seg.role}`;
      if (seg.role === CONTEXT_LINE_ROLES.PRIOR) priors.push(token);
      else if (seg.role === CONTEXT_LINE_ROLES.FOLLOWING) followings.push(token);
    }
    return {
      planRevision: parsed.planRevision,
      targetCueId: parsed.targetCueId,
      priors,
      followings
    };
  }

  /**
   * 表示側の following が保存側より長いとき、保存 following が接頭辞なら再利用可。
   */
  function followingPrefixContextReuseMatch(displayFp, storedFp) {
    const display = splitFingerprintPriorFollowing(displayFp);
    const stored = splitFingerprintPriorFollowing(storedFp);
    if (!display || !stored) return { ok: false, reason: "unparseable" };
    if (display.planRevision !== stored.planRevision) {
      return { ok: false, reason: "planRevision" };
    }
    if (display.targetCueId !== stored.targetCueId) {
      return { ok: false, reason: "targetCueId" };
    }
    if (
      display.priors.length !== stored.priors.length
      || display.priors.some((token, index) => token !== stored.priors[index])
    ) {
      return { ok: false, reason: "prior_mismatch" };
    }
    if (stored.followings.length > display.followings.length) {
      return { ok: false, reason: "stored_more_following" };
    }
    for (let i = 0; i < stored.followings.length; i++) {
      if (stored.followings[i] !== display.followings[i]) {
        return { ok: false, reason: "following_not_prefix" };
      }
    }
    if (stored.followings.length >= display.followings.length) {
      return { ok: false, reason: "no_extra_following" };
    }
    return {
      ok: true,
      matchedFollowingCount: stored.followings.length,
      displayFollowingCount: display.followings.length
    };
  }

  const api = {
    CONTEXT_PLAN_REVISION,
    DEFAULT_LIMITS,
    CONTEXT_LINE_ROLES,
    normalizeContextCue,
    buildContextPacket,
    buildContextCacheFingerprint,
    buildContextAwareDedupeSuffix,
    parseContextCacheFingerprint,
    splitFingerprintPriorFollowing,
    followingPrefixContextReuseMatch,
    collectOrderedCuesFromVideo,
    contextTextLength
  };

  root.SpContextTranslationPlan = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
