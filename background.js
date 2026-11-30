// South Park AI Translate - Background Service Worker (Manifest V3) v2.2.4
/* eslint-disable no-undef */
if (typeof importScripts === "function") {
  importScripts("gemini_model_selector.js");
  importScripts("gemini_send_pace.js");
  importScripts("gemini_standard_model.js");
  importScripts("translation_revision.js");
  importScripts("character_name_glossary.js");
  importScripts("batch_response_contract.js");
  importScripts("context_translation_plan.js");
  importScripts("deepl_client.js");
  importScripts("gemini_safety_recovery.js");
} else if (typeof require === "function") {
  globalThis.SpGeminiModelSelector = require("./gemini_model_selector.js");
  globalThis.SpGeminiSendPace = require("./gemini_send_pace.js");
  globalThis.SpGeminiStandardModel = require("./gemini_standard_model.js");
  globalThis.SpTranslationCache = require("./translation_revision.js");
  globalThis.SpCharacterNameGlossary = require("./character_name_glossary.js");
  globalThis.SpBatchResponseContract = require("./batch_response_contract.js");
  globalThis.SpContextTranslationPlan = require("./context_translation_plan.js");
  globalThis.SpDeepLClient = require("./deepl_client.js");
  globalThis.SpGeminiSafetyRecovery = require("./gemini_safety_recovery.js");
}

const spSafetyRec =
  typeof SpGeminiSafetyRecovery !== "undefined"
    ? SpGeminiSafetyRecovery
    : typeof require === "function"
      ? require("./gemini_safety_recovery.js")
      : null;

function pickHarassmentHateFromRatings(safetyRatings) {
  return spSafetyRec && typeof spSafetyRec.pickHarassmentHateFromRatings === "function"
    ? spSafetyRec.pickHarassmentHateFromRatings(safetyRatings)
    : { harassment: null, hateSpeech: null };
}

const spDeepL =
  typeof SpDeepLClient !== "undefined"
    ? SpDeepLClient
    : typeof require === "function"
      ? require("./deepl_client.js")
      : null;

function getBatchResponseContract() {
  if (typeof SpBatchResponseContract !== "undefined") return SpBatchResponseContract;
  return null;
}
console.log("[SouthPark-AI] Background Service Worker loaded. Version: 2.2.4");

/**
 * 診断ログを chrome.storage.local に保存する（コンソールには出さない）。
 * diagOnBg() が true のときのみ保存する。
 * 保持件数は content.js と同じ 1500（500 だと render 量で観測窓が短くなる）。
 */
const SP_DIAG_MAX_ENTRIES = 1500;

async function spDiagBgLog(stage, data = {}) {
  try {
    const diagData = await chrome.storage.local.get("sp_diag");
    if (!diagData || diagData.sp_diag !== true) return;
    const existing = await chrome.storage.local.get("sp_diag_logs_v1");
    let logs = [];
    if (
      existing &&
      existing.sp_diag_logs_v1 &&
      Array.isArray(existing.sp_diag_logs_v1.logs)
    ) {
      logs = existing.sp_diag_logs_v1.logs;
    }
    const entry = {
      ts: Date.now(),
      stage,
      ...data,
      /** 発火元のステージ名（payload の stage で上書きされない別枠・content 側と同一方針） */
      emitStage: stage
    };
    logs.push(entry);
    if (logs.length > SP_DIAG_MAX_ENTRIES) {
      logs = logs.slice(-SP_DIAG_MAX_ENTRIES);
    }
    await chrome.storage.local.set({
      sp_diag_logs_v1: {
        logs,
        meta: {
          createdAt: Date.now(),
          maxEntries: SP_DIAG_MAX_ENTRIES,
          extensionVersion: "2.2.4"
        }
      }
    });
  } catch (_e) {
    // ストレージエラーは無視して処理を継続する
  }
}

/** sp_diag 時に storage とコンソールへ同じペイロードを出す（テストの findDiag 互換） */
const SP_DIAG_CONSOLE_TAGS = {
  "model-exclude-diag": "[SouthPark-AI][model-exclude-diag]",
  "model-exclude-summary": "[SouthPark-AI][model-exclude-summary]",
  "runtime-reason-trace": "[SouthPark-AI][runtime-reason-trace]",
  "gemini-content-block": "[SouthPark-AI][gemini-content-block]",
  "gemini-safety-recovery": "[SouthPark-AI][gemini-safety-recovery]",
  "gemini-safety-cue-retry": "[SouthPark-AI][gemini-safety-cue-retry]"
};

async function spDiagEmit(stage, data = {}) {
  await spDiagBgLog(stage, data);
  const tag = SP_DIAG_CONSOLE_TAGS[stage];
  if (!tag) return;
  try {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    const diagData = await chrome.storage.local.get("sp_diag");
    if (!diagData || diagData.sp_diag !== true) return;
    console.info(tag, data);
  } catch (_e) {
    // noop
  }
}

function snapshotGeminiReasonContext() {
  const halt = geminiRuntime && geminiRuntime.geminiHalt ? geminiRuntime.geminiHalt : null;
  return {
    lastSwitchReason: geminiRuntime.lastSwitchReason || null,
    lastSwitchAt: geminiRuntime.lastSwitchAt || null,
    activeModelId: geminiRuntime.activeModelId || null,
    geminiHaltActive: !!(halt && halt.active === true),
    geminiHaltDetail: halt && halt.detail ? halt.detail : null
  };
}

function traceRuntimeReasonUpdate(trigger, detail = {}) {
  void spDiagEmit("runtime-reason-trace", {
    trigger,
    ...snapshotGeminiReasonContext(),
    ...detail
  });
}

function getGeminiCacheTokenForDiag() {
  const spGem = typeof SpGeminiStandardModel !== "undefined" ? SpGeminiStandardModel : null;
  return spGem && typeof spGem.geminiModelTokenForCache === "function"
    ? spGem.geminiModelTokenForCache({ engine: "gemini" })
    : null;
}

/** sp_diag 時: アクティブ Lite 切替（キャッシュトークンは固定のまま） */
async function logModelSwitchDiag(prevId, nextId, reason) {
  if (prevId === nextId) return;
  const cacheToken = getGeminiCacheTokenForDiag();
  const payload = {
    prevModelId: prevId || null,
    nextModelId: nextId || null,
    switchReason: reason || null,
    cacheToken: cacheToken || null,
    cacheTokenUnchangedByActiveSwitch: true
  };
  void spDiagBgLog("model-switch", payload);
  try {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    const diagData = await chrome.storage.local.get("sp_diag");
    if (diagData && diagData.sp_diag === true) {
      console.info("[SouthPark-AI][model-switch]", payload);
    }
  } catch (_e) {
    // noop
  }
}

/**
 * 字幕欠落の 1回キャプチャ（Service Worker コンソールから直接呼ぶ）。
 *
 *   await spgtCaptureSubtitleGap()
 *   copy(JSON.stringify(self.__spgtCapture))
 *
 * MV3 では SW からの chrome.runtime.sendMessage は自分の onMessage に届かないため、
 * chrome.storage.local を直接読む。content / background のログは無ロックの
 * read-modify-write（500件 FIFO）なので、採取は「切れた直後」に行うこと。
 *
 * 層判定:
 *   A_送信履歴なし    : どの batch-* にも出ない → halt / 除外 / 送信停止 / enqueue
 *   B_送信したが失敗  : batch-fail.cueIds か partial の missingCueIds に出る
 *   C_受理したが未保存 : accept 済みなのに sp_cache_r* の cueId 集合に無い
 *   D_保存済みで未描画 : cache に有るのに render / render-empty で出ていない
 */
/** storage.local の上限（manifest に unlimitedStorage 無し = Chrome既定 10 MiB） */
const STORAGE_LOCAL_QUOTA_BYTES = 10 * 1024 * 1024;

/**
 * 文章の長さを 3 単位で測る。
 * Chrome の storage.local の quota 単位は実装依存なので、`JSON.stringify(...).length`
 * （＝UTF-16 code unit 数）を「バイト」と誤用すると、日本語訳で過大にも過小にもなり得る。
 * 実測値は `getBytesInUse` に従い、ここでは比較の目安として 3 種を並べる。
 * @returns {{chars:number, utf8:number, utf16:number}}
 */
function measureTextUnits(s) {
  const str = s == null ? "" : String(s);
  let utf8 = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) utf8 += 1;
    else if (c < 0x800) utf8 += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length &&
             str.charCodeAt(i + 1) >= 0xdc00 && str.charCodeAt(i + 1) <= 0xdfff) {
      utf8 += 4;
      i++;
    } else {
      utf8 += 3;
    }
  }
  return { chars: str.length, utf8, utf16: str.length * 2 };
}

function stringifySafe(v) {
  try {
    return JSON.stringify(v);
  } catch (e) {
    return "";
  }
}

/**
 * 桶キー `sp_cache_r{rev}_{encPath}_{engine}_{encModel}_{style}_{ctx}` を構成に戻す。
 * path は encodeURIComponent 済みで "_" を含む可能性があるため、
 * 形が確定している末尾（ctx / style / engine）から逆向きに切り出す。
 * @returns {{rev:number|null, path:string, engine:string, model:string, style:string, ctx:string}|null}
 */
function parseCacheKeyShape(key) {
  const s = String(key || "");
  const prefix = "sp_cache_r";
  if (s.indexOf(prefix) !== 0) return null;
  // "sp_cache_r11_..." の rev は prefix 直後の数字。
  // s.indexOf("_") を素で引くと "sp_cache" の "_" に当たって path が壊れる。
  const sep = s.indexOf("_", prefix.length);
  if (sep < 0) return null;
  const rev = Number(s.slice(prefix.length, sep));
  if (!Number.isFinite(rev)) return null;
  const tail = s.slice(sep + 1).split("_");
  if (tail.length < 5) return null;
  const ctx = tail[tail.length - 1];
  const style = tail[tail.length - 2];
  const modelEnc = tail[tail.length - 3];
  const engine = tail[tail.length - 4];
  const pathEnc = tail.slice(0, tail.length - 4).join("_");
  if (!/^ctx[01]$/.test(ctx)) return null;
  if (engine !== "gemini" && engine !== "deepl") return null;
  const decode = (v) => {
    try {
      return decodeURIComponent(String(v));
    } catch (e) {
      return String(v);
    }
  };
  return {
    rev: Number.isFinite(rev) ? rev : null,
    path: decode(pathEnc),
    engine,
    model: decode(modelEnc),
    style,
    ctx
  };
}
/**
 * 同一 cueId の複数 lineKey を比較し、「どの field が違うか」を型分けする。
 *
 * lineKey は FIELD_SEP(\x1e) 区切りで
 *   contract 形式: cue | cueId | start | end | speaker | multiSpeaker [| ctxfp | fingerprint]
 *   lookup 形式  : cue | cueId | speaker | ...
 * を持つ。実測で cueId・start・end が同一なのに key が複数ある場合、
 * 差は ctxfp（文脈指紋）だけである可能性が高い。その場合、訳文は同一で
 * 「隣接 cue の窓がズレた世代」が古い key として残り続けていることになる。
 *
 * @param {string[]} lineKeys
 * @param {Function} transOf lineKey -> trans 文字列
 * @returns {{type:string, diffIdx:number[], lenMismatch:boolean, fpPresenceMismatch:boolean, fpValueDiffers:boolean, transSame:boolean, transCount:number}}
 */
function stripFpTail(parts) {
  const at = parts.indexOf("ctxfp");
  if (at < 0) return { head: parts.join("\x1e"), hasFp: false, fp: null };
  const head = parts.slice(0, at).join("\x1e");
  const rest = parts.slice(at + 2).join("\x1e");
  return {
    head: rest ? head + "\x1e" + rest : head,
    hasFp: true,
    fp: parts[at + 1] != null ? String(parts[at + 1]) : ""
  };
}

function classifyLineKeyVariants(lineKeys, transOf) {
  const arr = (Array.isArray(lineKeys) ? lineKeys : []).map((s) => String(s).split("\x1e"));
  const out = {
    type: "unknown",
    diffIdx: [],
    lenMismatch: false,
    fpPresenceMismatch: false,
    fpValueDiffers: false,
    transSame: false,
    transCount: 0
  };
  if (arr.length < 2) return out;
  const base = arr[0];
  const diff = new Set();
  for (let i = 1; i < arr.length; i++) {
    const p = arr[i];
    if (p.length !== base.length) out.lenMismatch = true;
    const n = Math.max(p.length, base.length);
    for (let f = 0; f < n; f++) {
      if (String(p[f]) !== String(base[f])) diff.add(f);
    }
  }
  out.diffIdx = Array.from(diff).sort((a, b) => a - b);

  // ctxfp の有無／値だけを除外して本体が一致するなら「ctxfp 違いのみ」。
  // 旧実装は rows[0] に ctxfp が付いている場合だけ判定しており、
  // rows[0] が ctxfp 無し旧キーだと mixed に落ちていた（実測 mixed=2086 と lenMismatch=2086 が一致した原因）。
  const norm = arr.map(stripFpTail);
  const heads = new Set(norm.map((n) => n.head));
  const fpFlags = new Set(norm.map((n) => (n.hasFp ? 1 : 0)));
  const fps = new Set(norm.filter((n) => n.hasFp).map((n) => n.fp));
  /**
   * ctxfp 有無の混在は**残存カスではない**。Fix 4a が「ベースキー（ctxfp なし）へも別名保存」
   * した結果で、読みは ctxfp 付き → ベースの順に引くため、このベースキーを消すと
   * ctxfp ドリフト時の救済が死んで字幕が落ちる（＝過去の不具合を自分で再現する）。
   * よって保持数は「ベースキー 1 個 + ctxfp キー 1 個」を下限にする。
   */
  out.hasBaseAlias = norm.some((n) => !n.hasFp);
  out.hasFpKey = norm.some((n) => n.hasFp);
  out.keepAtLeast = (out.hasBaseAlias ? 1 : 0) + (out.hasFpKey ? 1 : 0);
  if (out.diffIdx.length === 0) {
    out.type = "identical_key";
  } else if (heads.size === 1) {
    out.fpPresenceMismatch = fpFlags.size > 1;
    out.fpValueDiffers = fps.size > 1;
    out.type = "ctxfp_only";
  } else {
    const ctxfpAt = base.indexOf("ctxfp");
    const only = (set) => out.diffIdx.every((f) => set.indexOf(f) >= 0);
    if (ctxfpAt >= 0 && only([ctxfpAt, ctxfpAt + 1])) out.type = "ctxfp_only";
    else if (only([2, 3])) out.type = "time_drift";
    else if (only([4, 5])) out.type = "speaker_drift";
    else out.type = "mixed";
  }

  const transSet = new Set();
  for (const k of lineKeys) {
    const t = transOf ? transOf(k) : "";
    if (typeof t === "string" && t) transSet.add(t);
  }
  out.transCount = transSet.size;
  out.transSame = transSet.size === 1;
  return out;
}



/**
 * 桶の整理（**dry-run 既定**）。
 *
 * 実重複＝同一 (rev / path / engine / style / ctx) グループ内で同一 cueId が複数桶に保存されている状態。
 * 兄弟桶フォールバック（Fix 3a）や rebind 時のメモリ保持（Fix 2）が live 桶へ同じ訳を写すため、
 * モデル切替のたびに積み上がる。放置すると storage.local（unlimitedStorage 無し＝10 MiB 上限）を
 * 圧迫し、保存失敗 → リロードで訳が消える事故の遠因になる。
 *
 * 安全性:
 *  - primary は **live 桶（liveCacheKeys / liveModel で特定）**。live がグループに無い場合のみ
 *    持行数の多い桶が primary になる（＝そのグループの桶はどれも live でない）
 *  - **live 桶は primary でなくても絶対に触らない**（stale 側から除外）
 *  - live が特定できない（`liveModel: ""` 宣言かつ liveCacheKeys 無し）場合は
 *    **apply:true でも書き込まない**（dry-run の提案のみ返す）
 *  - 除去対象は **訳文（trans）が同一かつ原文（orig）も同一の行だけ**。
 *    訳が違う／原文が違う行は apply:true でも消さない（orig 差は strict matching を壊すため）
 *  - 空になる桶だけキーごと削除する。非 cue_v2 / キー解釈不能（legacy）は対象外
 *  - apply が false の間はこの関数は一切書き込まない
 *  - **apply 時は桶を再読して削除集合を再検証する**（content 側の 1 秒デバウンス保存との
 *    lost-update 競合を避け、後から保存された訳を消さない）
 *
 * @param {{apply?: boolean, liveModel?: string, liveCacheKeys?: string[], limitGroups?: number}} opts
 *   liveModel: 現行モデルトークン。`""` を渡すと「live 不明」を明示宣言＝書き込み中止。
 *   liveCacheKeys: 現行セッションが実際に読む桶キー。**最も強い live 根拠**（SW runtime の
 *     getActiveModelId は既定 Lite を返しタブの実セッションと限らないため、運用ではこちらを渡す）
 * @returns {Promise<object>} 実行計画（apply が効いた場合のみ applied=true と実適用数を返す）
 */
async function spgtPruneStaleBuckets(opts) {
  const o = opts || {};
  /**
   * applied は後段で確定する（liveModel が不明な場合は apply:true でも書き込みを中止するため、
   * ここでは「希望」を保持するだけにする）。
   */
  const wantApply = o.apply === true;
  const res = {
    ok: true,
    at: new Date().toISOString(),
    applied: wantApply,
    scannedBuckets: 0,
    groupsInMulti: 0,
    bucketsInMulti: 0,
    prunableEntries: 0,
    prunableBytes: 0,
    /** prunableBytes の単位宣言（旧データは chars 基準だったため名前で自己申告する） */
    prunableBytesUnit: "utf8",
    variantKeptEntries: 0,
    emptiedBuckets: 0,
    /** 実際に適用した行数（apply 時の再検証で減ることがある） */
    appliedEntries: 0,
    /** 桶の再読込みで「今はもう削除してよい条件を満たさなくなった」行数（F1 対策の稼働証明） */
    raceAdjusted: 0,
    /** apply 中に対側から消えていた桶の数（F1: 全書きで復活させない） */
    skippedVanished: 0,
    /** live 判定の来源: liveCacheKeys / liveModel(opts) / runtime / unknown */
    liveSource: null,
    liveModelUsed: null,
    liveCacheKeysUsed: [],
    removedKeys: [],
    rewrittenKeys: [],
    groups: [],
    notes: []
  };
  let all = {};
  try {
    all = (await chrome.storage.local.get(null)) || {};
  } catch (e) {
    res.ok = false;
    res.notes.push("storage 読み取り失敗: " + e.message);
    return res;
  }
  const cacheKeys = Object.keys(all).filter((k) => k.indexOf("sp_cache_r") === 0);
  res.scannedBuckets = cacheKeys.length;
  if (!cacheKeys.length) {
    res.notes.push("対象の桶がありません（sp_cache_r* 無し）＝整理不要");
    return res;
  }

  const groups = new Map();
  let skippedLegacy = 0;
  for (const key of cacheKeys) {
    const shape = parseCacheKeyShape(key);
    if (!shape) {
      skippedLegacy++;
      continue;
    }
    const payload = all[key] || {};
    if (payload.__format !== "cue_v2" || !payload.lines || typeof payload.lines !== "object") continue;
    const gk = [shape.rev, shape.path, shape.engine, shape.style, shape.ctx].join("|");
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push({
      key,
      shape,
      payload,
      /** 桶の選定はキー文字列で行うので、primary 判定もキー側モデル基準にする */
      model: shape.model || payload.__model || "(model無し)",
      payloadModel: payload.__model || null,
      modelMismatch: !!(payload.__model && shape.model && payload.__model !== shape.model),
      entries: Object.keys(payload.lines).length
    });
  }
  if (skippedLegacy) res.notes.push("キー解釈不能（legacy 混入）" + skippedLegacy + " 件は対象外");

  /** キー側モデルと payload.__model の不一致（primary 判定はキー側を使う） */
  const mismatchRows = [];
  for (const rows of groups.values()) {
    for (const r of rows) {
      if (r.modelMismatch) {
        mismatchRows.push({ key: String(r.key).slice(0, 120), keyModel: r.shape.model, payloadModel: r.payloadModel });
      }
    }
  }
  res.modelMismatchBuckets = mismatchRows.length;
  res.modelMismatchSamples = mismatchRows.slice(0, 5);
  if (mismatchRows.length) {
    res.notes.push(
      "桶キーのモデルと payload.__model の不一致 " + mismatchRows.length +
        " 個（primary 判定・グループ化はキー側モデルを使用。訳の削除は行わない）"
    );
  }

  /**
   * live（現在 表示に使われている桶）の特定。
   *  - `opts.liveCacheKeys`: 呼び出し側（content / tab）が実際に使っている桶キー。**最も強い根拠**
   *  - `opts.liveModel` / SW runtime: モデルトークンからの推定。halt 中・ runtime 未ロードでは null
   *  - live が「不明」のときはどれが live か決められないため **書き込みを中止**する（F2 の実害を潰す）
   *  - live が既知でグループ内に無いケースは安全（＝そのグループの桶はどれも live でない）
   */
  const liveKeys = new Set(
    (Array.isArray(o.liveCacheKeys) ? o.liveCacheKeys : [])
      .map((k) => String(k || ""))
      .filter((k) => k.indexOf("sp_cache_r") === 0)
  );
  const modelFromOpts = typeof o.liveModel === "string" && o.liveModel ? o.liveModel : null;
  /**
   * `liveModel: ""` は「live が不明である」ことを**明示宣言**する（runtime 照会へフォールバックしない）。
   * runtime の getActiveModelId は既定 Lite を返すことがあり、**タブの実セッションと限らない**ため、
   * 運用側が「不明」と判定できる経路が必要になる（実測 2026-11-28: 遊 runtime で "gemini-flash-lite-latest"）。
   */
  const liveUnknownDeclared = o.liveModel === "";
  const runtimeModel = !modelFromOpts && !liveUnknownDeclared && spModelSel
    ? spModelSel.getActiveModelId(geminiRuntime)
    : null;
  const liveModel = modelFromOpts || runtimeModel || null;
  const liveKnown = liveKeys.size > 0 || !!liveModel;
  res.liveModelUsed = liveModel;
  res.liveCacheKeysUsed = Array.from(liveKeys);
  res.liveSource = liveKeys.size
    ? "liveCacheKeys"
    : liveModel
      ? (modelFromOpts ? "opts.liveModel" : "runtime")
      : "unknown";

  const apply = wantApply && liveKnown;
  res.applied = apply;
  if (wantApply && !liveKnown) {
    res.notes.push(
      "live 桶を特定できない（liveModel が halt 中/未取得で liveCacheKeys も無し）ため " +
      "書き込みを中止しました。dry-run の提案のみ。`{ liveCacheKeys: [現行の桶キー] }` を渡してください"
    );
  }

  /** どちらが live かを判定する共通式（キー指定をモデル指定より優先） */
  const isLiveRow = (r) => liveKeys.has(r.key) || (!!liveModel && r.model === liveModel);

  const limit = typeof o.limitGroups === "number" ? o.limitGroups : 40;
  const multi = Array.from(groups.values()).filter((rows) => rows.length >= 2);
  res.groupsInMulti = multi.length;
  res.bucketsInMulti = multi.reduce((n, rows) => n + rows.length, 0);

  for (const rows of multi.slice(0, limit)) {
    const sorted = rows.slice().sort((a, b) => {
      const la = isLiveRow(a) ? 1 : 0;
      const lb = isLiveRow(b) ? 1 : 0;
      if (la !== lb) return lb - la;
      if (b.entries !== a.entries) return b.entries - a.entries;
      return a.key < b.key ? -1 : 1;
    });
    const primary = sorted[0];
    const primaryLines = primary.payload.lines;
    const group = {
      path: primary.shape.path,
      engine: primary.shape.engine,
      style: primary.shape.style,
      ctx: primary.shape.ctx,
      rev: primary.shape.rev,
      primaryModel: primary.model,
      primaryIsLive: isLiveRow(primary),
      /** このグループに含まれる live 桶（F2: primary 以外に live があれば stale から除外される） */
      liveKeysInGroup: rows.filter(isLiveRow).map((r) => r.key),
      stale: []
    };

    for (const row of sorted.slice(1)) {
      /** 防御: live 桶は primary に選ばれなくても絶対に触らない */
      if (isLiveRow(row)) continue;
      const dropKeys = [];
      let variant = 0;
      for (const lineKey of Object.keys(row.payload.lines)) {
        const mine = row.payload.lines[lineKey];
        const theirs = Object.prototype.hasOwnProperty.call(primaryLines, lineKey) ? primaryLines[lineKey] : null;
        const myTrans = mine && typeof mine.trans === "string" ? mine.trans : "";
        const theirTrans = theirs && typeof theirs.trans === "string" ? theirs.trans : "";
        /**
         * 削除は「訳が同一」かつ「原文も同一（どちらも欠落も含む）」のみ。
         * start/end/speaker は lineKey そのものなので不一致は構造上ありえないが、
         * orig はキー外なので違うと strict matching（batch_response_contract.js:60-62）が
         * 弾き、その桶へ戻した時に字幕が落ちる（Q2 で見つかった実穴）。
         */
        const myOrig = mine && typeof mine.orig === "string" ? mine.orig : null;
        const theirOrig = theirs && typeof theirs.orig === "string" ? theirs.orig : null;
        if (myTrans && theirTrans && myTrans === theirTrans && myOrig === theirOrig) dropKeys.push(lineKey);
        else variant++;
      }
      res.variantKeptEntries += variant;
      if (!dropKeys.length) continue;

      let bytes = 0;
      for (const k of dropKeys) {
        /** capture と同じ単位（UTF-8 バイト）で測る。chars 基準だと日本語訳で過小になる */
        bytes += measureTextUnits(k + stringifySafe(row.payload.lines[k] || "")).utf8;
      }
      res.prunableEntries += dropKeys.length;
      res.prunableBytes += bytes;
      const becomesEmpty = dropKeys.length === row.entries;
      if (becomesEmpty) res.emptiedBuckets++;
      group.stale.push({
        model: row.model,
        payloadModel: row.payloadModel,
        modelMismatch: row.modelMismatch,
        entries: row.entries,
        prunable: dropKeys.length,
        variantKept: variant,
        bytes,
        becomesEmpty
      });

      if (!apply) continue;
      try {
        /**
         * F1: ここまでの走査中に、対側（content.js の 1 秒デバウンス保存 `content.js:3234`）が
         * 同じ桶へ書き込んでいる可能性がある。古いスナップショットをそのまま set/remove すると
         * **後から保存された訳を消す**ため、書く直前に桶を再読して削除集合を再検証する。
         */
        const freshWrap = (await chrome.storage.local.get(row.key)) || {};
        const fresh = freshWrap[row.key];
        if (!fresh || typeof fresh !== "object" || !fresh.lines || typeof fresh.lines !== "object") {
          res.skippedVanished++;
          res.notes.push(
            "skipped(vanished) apply 中に桶が消えました: " + String(row.key).slice(0, 48) + "（再作成しません）"
          );
          continue;
        }
        const freshLines = fresh.lines;
        const origOf = (v) => (v && typeof v.orig === "string" ? v.orig : null);
        const transOf = (v) => (v && typeof v.trans === "string" ? v.trans : "");
        const safeDrop = dropKeys.filter((k) => {
          if (!Object.prototype.hasOwnProperty.call(freshLines, k)) return false;
          const now = freshLines[k];
          const before = row.payload.lines[k];
          /** 対側が書き換えた行は「同一訳だった」前提が崩れているので触らない */
          if (transOf(now) !== transOf(before)) return false;
          if (origOf(now) !== origOf(before)) return false;
          const base = primaryLines[k];
          if (!base) return false;
          return transOf(now) === transOf(base) && origOf(now) === origOf(base);
        });
        const adjusted = dropKeys.length - safeDrop.length;
        if (adjusted > 0) res.raceAdjusted += adjusted;
        if (!safeDrop.length) {
          res.notes.push("skipped(race) " + String(row.key).slice(0, 48) + "：apply 中に対側が更新（" + adjusted + " 行）");
          continue;
        }
        /** 空になる判定も再読後の実数で（row.entries は古いスナップショット） */
        const freshEntryCount = Object.keys(freshLines).length;
        if (safeDrop.length === freshEntryCount) {
          await chrome.storage.local.remove(row.key);
          res.removedKeys.push(row.key);
          res.appliedEntries += safeDrop.length;
        } else {
          const kept = {};
          for (const k of Object.keys(freshLines)) {
            if (!safeDrop.includes(k)) kept[k] = freshLines[k];
          }
          const nextPayload = { ...fresh, lines: kept };
          await chrome.storage.local.set({ [row.key]: nextPayload });
          row.payload = nextPayload;
          res.rewrittenKeys.push(row.key);
          res.appliedEntries += safeDrop.length;
        }
      } catch (e) {
        res.ok = false;
        res.notes.push("書き込み失敗 " + row.key.slice(0, 48) + ": " + e.message);
      }
    }
    if (group.stale.length) res.groups.push(group);
  }

  if (multi.length > limit) {
    res.notes.push("重複グループが " + multi.length + " 件あり、先頭 " + limit + " 件だけ処理（残 " + (multi.length - limit) + " 件）");
  }
  res.notes.push(
    (apply ? "適用済み: " : "dry-run（書き込みゼロ）: ") +
      "除去候補 " + res.prunableEntries + " 行 / " + Math.round(res.prunableBytes / 1024) + " KiB、" +
      "空になる桶 " + res.emptiedBuckets + " 個、訳が違い保持 " + res.variantKeptEntries + " 行"
  );
  if (apply) {
    res.notes.push(
      "実適用 " + res.appliedEntries + " 行（桶 " + res.rewrittenKeys.length + " 書換 / " +
      res.removedKeys.length + " 削除）、再読込みで取りやめ " + res.raceAdjusted + " 行、" +
      "apply 中に消えた桶 " + res.skippedVanished + " 個"
    );
  }
  /** live 判定の来源を常に開示（不明なら apply していない） */
  res.notes.push(
    "live 判定: " + res.liveSource +
    (res.liveModelUsed ? " / model=" + res.liveModelUsed : "") +
    (res.liveCacheKeysUsed.length ? " / keys=" + res.liveCacheKeysUsed.length : "") +
    (liveKnown ? "" : " ＝不明")
  );
  if (apply && res.raceAdjusted > 0) {
    res.notes.push("注: 走査中に対側が桶へ書き込みました（content の 1 秒デバウンス保存）。再検証で消さずに残した行があります");
  }
  if (!apply && res.prunableEntries > 0 && liveKnown) {
    res.notes.push(
      "適用するなら: await spgtPruneStaleBuckets({ apply: true, liveCacheKeys: [現行セッションの桶キー] })"
    );
  }
  if (res.prunableEntries === 0 && res.bucketsInMulti > 0) {
    res.notes.push(
      "除去候補ゼロ＝複数桶だが、訳が違う／原文が違う／既に整理済みのいずれか（固有行 " +
      res.variantKeptEntries + " 行が残ります）"
    );
  }
  return res;
}

/**
 * capture の storage 保存専用スリム化。
 * 返り値（console 側）は完全な res のまま、**storage に書く分だけ**を縮める。
 * 実測 2026-11-29: diag 系が 1.36 MB（使用量の 17.6%）を占め、桶（訳）を押し出していた。
 * escape hatch: `spgtCaptureSubtitleGap({ storeFullCapture: true })` で従来どおり全量保存。
 */
const CAPTURE_SLIM_ARRAY = {
  caches: 10, cacheEpisodes: 4, triage: 16, keyDiff: 8, bucketOrphans: 16,
  multiKeySamples: 2, renderTail: 4, renderEmptyTail: 4, cacheRebind: 3,
  cacheTokenTail: 2, displaySkipReasons: 12, holdMiss: 12, haltEvents: 5,
  modelFallbackPairs: 4, notes: 40, stageCounts: 24
};
const CAPTURE_SLIM_ARRAY_DEFAULT = 16;
const CAPTURE_SLIM_STR = 140;
const CAPTURE_SLIM_DEPTH = 7;

function slimCaptureValue(value, keyName, depth, cuts) {
  if (typeof value === "string") {
    if (value.length > CAPTURE_SLIM_STR) {
      cuts.str += 1;
      return value.slice(0, CAPTURE_SLIM_STR) + "…" + value.length + "字";
    }
    return value;
  }
  if (Array.isArray(value)) {
    const cap = CAPTURE_SLIM_ARRAY[keyName] || CAPTURE_SLIM_ARRAY_DEFAULT;
    let src = value;
    if (value.length > cap) {
      cuts.arrays.push({ key: keyName || "(root)", from: value.length, to: cap });
      src = value.slice(0, cap);
    }
    if (depth >= CAPTURE_SLIM_DEPTH) {
      cuts.depth += 1;
      return src.slice(0, 4).map(() => "[deep]");
    }
    return src.map((v) => slimCaptureValue(v, "", depth + 1, cuts));
  }
  if (value && typeof value === "object") {
    if (depth >= CAPTURE_SLIM_DEPTH) {
      cuts.depth += 1;
      return "[deep]";
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = slimCaptureValue(v, k, depth + 1, cuts);
    return out;
  }
  return value;
}

function buildSlimCapturePayload(src) {
  const cuts = { arrays: [], str: 0, depth: 0 };
  const payload = slimCaptureValue(src, "", 0, cuts);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    payload.__slim = {
      at: new Date().toISOString(),
      arrayCuts: cuts.arrays,
      longStrings: cuts.str,
      deepCuts: cuts.depth
    };
  }
  return { payload, cuts };
}

const DEFAULT_DIAG_TRIM_ENTRIES = 600;

/**
 * diag ログの間引き。**dry-run 既定**（apply:true を渡すまで一切書き込まない）。
 *
 * 訳（`sp_cache_r*`）・設定・runtime には**一切触れない**。対象は次の 2 キーだけ:
 *   - `sp_diag_logs_v1` : 末尾 maxEntries 件に切り詰める（＝**新しい方を残す**）
 *   - `sp_diag_capture_v1` : `dropCapture: true` のときだけ削除
 *
 * @param {{maxEntries?:number, apply?:boolean, dropCapture?:boolean}} opts
 * @returns {Promise<object>} 前後件数・前後バイト・stage 内訳・ freedBytes・applied
 */
async function spgtTrimDiagLogs(opts) {
  const o = opts || {};
  const apply = o.apply === true;
  const maxEntries = Number.isFinite(o.maxEntries) && o.maxEntries > 0
    ? Math.floor(o.maxEntries)
    : DEFAULT_DIAG_TRIM_ENTRIES;
  const dropCapture = o.dropCapture === true;
  const res = {
    ok: true,
    at: new Date().toISOString(),
    applied: false,
    maxEntries,
    touchKeys: ["sp_diag_logs_v1"].concat(dropCapture ? ["sp_diag_capture_v1"] : []),
    bucketKeysTouched: 0,
    beforeEntries: 0,
    afterEntries: 0,
    removedEntries: 0,
    beforeBytes: 0,
    afterBytes: 0,
    freedBytes: 0,
    byStageBefore: {},
    byStageAfter: {},
    captureBytesBefore: 0,
    captureBytesAfter: 0,
    captureDropped: dropCapture,
    notes: []
  };
  let all = {};
  try {
    all = (await chrome.storage.local.get(["sp_diag_logs_v1", "sp_diag_capture_v1"])) || {};
  } catch (e) {
    res.ok = false;
    res.notes.push("storage 読み取り失敗: " + e.message);
    return res;
  }
  const holder = all.sp_diag_logs_v1;
  const logs = holder && Array.isArray(holder.logs) ? holder.logs : [];
  const stageOf = (e) => (e && (e.emitStage || e.stage)) || "(none)";
  res.beforeEntries = logs.length;
  res.beforeBytes = measureTextUnits(stringifySafe(holder)).utf8;
  logs.forEach((e) => { const s = stageOf(e); res.byStageBefore[s] = (res.byStageBefore[s] || 0) + 1; });
  const keep = logs.length > maxEntries ? logs.slice(logs.length - maxEntries) : logs.slice();
  res.afterEntries = keep.length;
  res.removedEntries = res.beforeEntries - keep.length;
  res.afterBytes = measureTextUnits(stringifySafe({ logs: keep })).utf8;
  res.freedBytes = Math.max(0, res.beforeBytes - res.afterBytes);
  keep.forEach((e) => { const s = stageOf(e); res.byStageAfter[s] = (res.byStageAfter[s] || 0) + 1; });
  res.captureBytesBefore = measureTextUnits(stringifySafe(all.sp_diag_capture_v1)).utf8;
  res.captureBytesAfter = dropCapture ? 0 : res.captureBytesBefore;

  if (!res.removedEntries && !dropCapture) {
    res.notes.push(
      "間引き不要（" + logs.length + " 件 ≤ maxEntries " + maxEntries + "）。書き込みません"
    );
    return res;
  }
  if (!apply) {
    res.notes.push(
      "dry-run（書き込みゼロ）: " + res.removedEntries + " 件削除で " + Math.round(res.freedBytes / 1024) + " KiB、" +
      (dropCapture ? "capture " + Math.round(res.captureBytesBefore / 1024) + " KiB も削除" : "capture は維持") +
      "。適用するなら await spgtTrimDiagLogs({ apply: true, maxEntries: " + maxEntries + " })"
    );
    return res;
  }
  try {
    if (res.removedEntries) {
      const nextHolder = Object.assign({}, holder || {}, { logs: keep });
      await chrome.storage.local.set({ sp_diag_logs_v1: nextHolder });
    }
    if (dropCapture) await chrome.storage.local.remove("sp_diag_capture_v1");
    res.applied = true;
    res.notes.push(
      "適用済み: ログ " + res.removedEntries + " 件削除（" + Math.round(res.freedBytes / 1024) + " KiB）" +
      (dropCapture ? " / capture 削除（" + Math.round(res.captureBytesBefore / 1024) + " KiB）" : "") +
      "。訳（sp_cache_r*）は未変更"
    );
  } catch (e) {
    res.ok = false;
    res.notes.push("書き込み失敗: " + e.message);
  }
  return res;
}

async function spgtCaptureSubtitleGap(opts) {
  const o = opts || {};
  const LOG_LIMIT = typeof o.logLimit === "number" ? o.logLimit : 1500;
  const CUE_SAMPLE = typeof o.cueSample === "number" ? o.cueSample : 60;
  const res = { capturedAt: new Date().toISOString(), ok: true, notes: [] };

  let all = {};
  try {
    all = (await chrome.storage.local.get(null)) || {};
  } catch (e) {
    res.ok = false;
    res.notes.push("storage 読み取り失敗: " + e.message);
  }
  res.diagEnabled = all.sp_diag === true;
  if (!res.diagEnabled) res.notes.push("sp_diag が OFF → ログが蓄積されていません");

  /**
   * storage.local の実使用量。manifest に unlimitedStorage が無いので上限は 10 MiB。
   * 桶は増える一方で削除経路が popup の全消ししかないため、使用量を常時見る。
   */
  res.storageQuotaBytes = STORAGE_LOCAL_QUOTA_BYTES;
  try {
    if (chrome.storage.local.getBytesInUse) {
      res.storageBytesInUse = await chrome.storage.local.getBytesInUse(null);
    }
  } catch (e) {
    res.storageBytesInUse = null;
    res.notes.push("getBytesInUse 失敗: " + e.message);
  }

  const bucket = all.sp_diag_logs_v1;
  const logs = bucket && Array.isArray(bucket.logs) ? bucket.logs : [];
  res.logCount = logs.length;
  res.logWindow = logs.length
    ? { from: new Date(logs[0].ts).toISOString(), to: new Date(logs[logs.length - 1].ts).toISOString() }
    : null;

  const byStage = {};
  let legacyUntagged = 0;
  for (const e of logs.slice(-LOG_LIMIT)) {
    // emitStage が正。旧版ログは stage を使う（payload の stage に汚染され得る）
    const key = e && (e.emitStage || e.stage);
    if (!key) continue;
    if (!e.emitStage) legacyUntagged++;
    (byStage[key] = byStage[key] || []).push(e);
  }
  if (legacyUntagged) {
    res.notes.push("emitStage 無しログが " + legacyUntagged + " 件＝拡張の再読込前の採取です（stage 名が payload に汚染されている可能性）");
  }
  res.stageCounts = Object.keys(byStage).sort().reduce((m, k) => ((m[k] = byStage[k].length), m), {});
  /**
   * 「ログが無い」を切り分ける自己診断。
   * 実測 2026-11-29: 字幕は出ているのに renderTail / cache-token / batch-send が空の採取が起きた。
   * `spDiagContentLog` は catch を握り潰す（`content.js:46-48`）ため、拡張再読込後にページを
   * reload していない**孤立 content script は全 diag を無言で停止**する。次採取で判別できるようにする。
   */
  const CONTENT_STAGES = ["render", "batch-send", "batch-accept", "cache-token"];
  const nowMs = Date.now();
  const newestTs = logs.length ? Number(logs[logs.length - 1].ts) || 0 : 0;
  const renderLogs = byStage.render || [];
  const oldestTs = logs.length ? Number(logs[0].ts) || 0 : 0;
  /**
   * 追放の実害は「件数」ではなく**リングが保持できている時間**で決まる。
   * 実測⑫（2026-11-29）: 間引き後は 484 件 / 625 秒 = 0.77 件/秒 で render 80.6% だったが、
   * リングは 10 分以上を保持できていたため **cache-load 等は追放されていない**（＝その窓で発火しなかっただけ）。
   * 実測⑪（300 件 / 約30秒）は逆に、保持時間が短く追放の影響が出ていた。
   */
  const coverageSec = (newestTs && oldestTs && newestTs > oldestTs) ? Math.round((newestTs - oldestTs) / 1000) : 0;
  const eventsPerSec = coverageSec > 0 ? Math.round((logs.length / coverageSec) * 100) / 100 : null;
  const renderShare = logs.length ? renderLogs.length / logs.length : 0;
  const coverageOk = coverageSec >= 180;
  res.diagFreshness = {
    logCount: logs.length,
    newestAgeSec: newestTs ? Math.max(0, Math.round((nowMs - newestTs) / 1000)) : null,
    diagEnabled: res.diagEnabled === true,
    contentStagesPresent: CONTENT_STAGES.filter((s) => (byStage[s] || []).length > 0),
    contentStagesMissing: CONTENT_STAGES.filter((s) => !((byStage[s] || []).length > 0)),
    renderEntries: renderLogs.length,
    /** render がリングを占有していると、cache-load / batch-send 等は数秒で押し出されて消える */
    renderSharePct: logs.length ? Math.round(renderShare * 1000) / 10 : null,
    /** high=追放の実害あり / watch=占有しているが保持時間が十分（未発火） / low=問題なし */
    evictionRisk: renderShare > 0.8 ? (coverageOk ? "watch" : "high") : "low",
    /** リングが保持している時間と事件速度（間引き前後の比較に使う） */
    coverageSec,
    eventsPerSec,
    /** 欠けている stage が「追放」なのか「この窓で発火なし」なのか */
    stageGaps: CONTENT_STAGES.reduce((m, s) => {
      if (!((byStage[s] || []).length > 0)) m[s] = renderShare > 0.8 && !coverageOk ? "evicted" : "not-emitted-in-window";
      return m;
    }, {}),
    lastRenderAgeSec: renderLogs.length
      ? Math.max(0, Math.round((nowMs - (Number(renderLogs[renderLogs.length - 1].ts) || 0)) / 1000))
      : null,
    suspect: null
  };
  /**
   * 「 LOAD / REBIND / batch-send が空」を**未発火と読み違えない**ための申告。
   * 実測⑩では リング上限 1500 に render が張り付き（97.5%）数秒で追放していた。
   */
  if (res.diagFreshness.evictionRisk === "high") {
    res.notes.push(
      "diag ログ " + logs.length + " 件のうち render が " + res.diagFreshness.renderSharePct +
      "% を占有し、保持は " + coverageSec + " 秒分だけ → **cache-load / batch-accept / cache-token は" +
      "未発火ではなく押し出された可能性**。発生の数秒以内に capture か `spgtTrimDiagLogs` で間引く" +
      "（`LOAD` 空を『復経ゼロ』と読まない）"
    );
  } else if (res.diagFreshness.evictionRisk === "watch") {
    res.notes.push(
      "render 占有 " + res.diagFreshness.renderSharePct + "% だがリングは " + coverageSec +
      " 秒分（" + eventsPerSec + " 件/秒）を保持 → **追放は起きていない**。欠けている stage はこの窓で発火しただけ" +
      "（" + Object.keys(res.diagFreshness.stageGaps).join(" / ") + "）"
    );
  }
  if (!res.diagEnabled) {
    res.diagFreshness.suspect = "diag_off";
  } else if (!logs.length) {
    res.diagFreshness.suspect = "no_logs";
    res.notes.push("ログ 0 件＝diag を ON にした直後か間引き／初期化直後。動画を 30 秒以上再生してから再採取してください");
  } else if (!res.diagFreshness.contentStagesPresent.length) {
    res.diagFreshness.suspect = "content_silent";
    res.notes.push(
      "ページ側 content のログが 1 件も無い（render / batch-send / batch-accept / cache-token すべて不在）" +
      "＝**拡張再読込後にページを reload していない**可能性が高い（孤立 content script は storage 書き込みで" +
      " 'Extension context invalidated' を受けて無言停止する）。動画タブを F5 → 字幕が出てから再採取。" +
      "判定は page コンソールで `__spDebugCueCache()` を叩く（例外が出れば確定）"
    );
  } else if (res.diagFreshness.lastRenderAgeSec !== null && res.diagFreshness.lastRenderAgeSec > 120) {
    res.diagFreshness.suspect = "render_stale";
    res.notes.push(
      "最後の render から " + res.diagFreshness.lastRenderAgeSec + " 秒経過＝採取窓に描画が入っていない。" +
      "字幕が出ている瞬間に capture を実行する（renderTail はログ末尾の数件だけ）"
    );
  } else if (logs.length <= 60 && !renderLogs.length) {
    /** render の証拠が無い短窓だけ疑う（間引き直後など）。normal な短窓では警告しない */
    res.diagFreshness.suspect = "log_window_short";
    res.notes.push("ログ " + logs.length + " 件と短く render も無い（間引き直後の可能性）。動画を 30 秒以上再生してから再採取");
  }

  const idsOf = (e, f) => (e && Array.isArray(e[f]) ? e[f].filter(Boolean) : []);
  const acceptedCueIds = new Set((byStage["batch-accept"] || []).flatMap((e) => idsOf(e, "cueIds")));
  const failedCueIds = new Set((byStage["batch-fail"] || []).flatMap((e) => idsOf(e, "cueIds")));
  const partialMissing = new Set((byStage["batch-partial-accept"] || []).flatMap((e) => idsOf(e, "missingCueIds")));
  res.accept = {
    acceptedCueCount: acceptedCueIds.size,
    failedCueCount: failedCueIds.size,
    partialMissingCueCount: partialMissing.size,
    partialDetail: (byStage["batch-partial-accept"] || []).slice(-6).map((e) => ({
      ts: new Date(e.ts).toISOString(),
      acceptedCount: e.acceptedCount,
      missingCount: e.missingCount,
      missingCueIds: idsOf(e, "missingCueIds").slice(0, CUE_SAMPLE)
    }))
  };
  res.failures = (byStage["batch-fail"] || []).slice(-10).map((e) => ({
    ts: new Date(e.ts).toISOString(),
    failStage: e.stage,
    kind: e.geminiErrorKind,
    status: e.status,
    requestModel: e.requestModel,
    responseModel: e.responseModel,
    modelsAttempted: e.geminiModelsAttempted,
    retryAfterMs: e.retryAfterMs,
    cueIds: idsOf(e, "cueIds").slice(0, CUE_SAMPLE),
    msg: e.messageHead
  }));

  const reports = byStage["untranslated-report"] || [];
  const lastReport = reports.length ? reports[reports.length - 1] : null;
  res.untranslated = lastReport
    ? { episode: lastReport.episode, count: lastReport.count, items: (lastReport.items || []).slice(0, 120) }
    : null;
  res.untranslatedReportCount = reports.length;

  res.renderTail = (byStage.render || []).slice(-6).map((e) => ({
    ts: new Date(e.ts).toISOString(),
    currentTime: e.currentTime,
    shownCueIds: e.shownCueIds,
    translatedFlags: e.translatedFlags,
    resolveOutcomes: e.resolveOutcomes,
    resolveSources: e.displayResolveSources
  }));
  res.renderEmptyTail = (byStage["render-empty"] || []).slice(-8).map((e) => ({
    ts: new Date(e.ts).toISOString(),
    currentTime: e.currentTime,
    reason: e.reason,
    builtCount: e.builtCount,
    visibleCount: e.visibleCount,
    haltActive: e.haltActive,
    isCacheLoaded: e.isCacheLoaded,
    displayMode: e.displayMode,
    overlay: e.overlayControlsSubs,
    activeCues: e.activeCues
  }));
  res.displaySkipReasons = (byStage["display-cue-skip"] || []).reduce((m, e) => {
    m[e.reason] = (m[e.reason] || 0) + 1;
    return m;
  }, {});
  res.holdMiss = (byStage["hold-miss"] || []).length;
  res.cacheRebind = (byStage["cache-rebind"] || []).slice(-5);
  res.cacheTokenTail = (byStage["cache-token"] || []).slice(-4);
  const rt = all.sp_gemini_runtime_v1 || null;
  const isLite = (id) =>
    spModelSel && typeof spModelSel.isLiteCandidateId === "function"
      ? spModelSel.isLiteCandidateId(id)
      : typeof id === "string" && /^gemini-/i.test(id) && /lite/i.test(id);
  if (rt) {
    const avail = rt.listCache && Array.isArray(rt.listCache.availableIds) ? rt.listCache.availableIds : [];
    /** lite を含むが別モダリティ専用（翻訳に使うと 429→桶移動→字幕消失） */
    const nonTranslationLite = avail.filter(
      (id) =>
        typeof id === "string" &&
        /^gemini-/i.test(id) &&
        /lite/i.test(id) &&
        !!(spModelSel && typeof spModelSel.isNonTranslationLiteVariant === "function" &&
          spModelSel.isNonTranslationLiteVariant(id))
    );
    res.runtime = {
      activeModelId: rt.activeModelId || null,
      halted: !!(rt.geminiHalt && rt.geminiHalt.active),
      haltReason: (rt.geminiHalt && rt.geminiHalt.reason) || null,
      haltDetail: (rt.geminiHalt && rt.geminiHalt.detail) || null,
      lastSwitchReason: rt.lastSwitchReason || null,
      sendPauseRemainMs: typeof rt.sendPauseUntil === "number" ? Math.max(0, rt.sendPauseUntil - Date.now()) : 0,
      excludedUntil: rt.excludedUntil || {},
      excludedMeta: rt.excludedMeta || {},
      unavailableModels: Object.keys(rt.unavailableModels || {}),
      /**
       * F3: 除窗外観は live 判定を使う。永続 Object の excludedUntil は期限切れが残り得る
       * （削除は isModelExcluded() の lazy delete のみ＝gemini_model_selector.js:604-607）。
       * getGeminiModelStatusSnapshot は live の Map ランタイムを読むので、
       * ここで取るのが「今まさに除外中」の唯一正しい集合。失敗時は null に縮退（診断専用）。
       */
      transientExclusions: (() => {
        try {
          const snap = typeof getGeminiModelStatusSnapshot === "function" ? getGeminiModelStatusSnapshot() : null;
          return snap && Array.isArray(snap.transientExclusions) ? snap.transientExclusions : null;
        } catch (e) {
          return null;
        }
      })(),
      listCacheAgeMs: rt.listCache && typeof rt.listCache.at === "number" ? Date.now() - rt.listCache.at : null,
      availableIds: avail,
      liteInListCache: avail.filter(isLite),
      nonLiteInListCache: avail.filter((id) => !isLite(id)),
      nonTranslationLiteInListCache: nonTranslationLite
    };
    /**
     * F3: 「今まさに除外中」と「解除済みなのに永続 Object に残っている」を分ける。
     * live 判定（transientExclusions）が取れない場合のみ、従来の永続 Object 一覧へ後退する。
     */
    {
      const te = Array.isArray(res.runtime.transientExclusions) ? res.runtime.transientExclusions : null;
      const persisted = Object.keys(rt.excludedUntil || {});
      res.runtime.excluded = te ? te.map((x) => x.modelId) : persisted;
      res.runtime.excludedStale = te
        ? persisted.filter((k) => !te.some((x) => x.modelId === k))
        : [];
      res.runtime.recoveryEtaMin = te && te.length
        ? Math.ceil(Math.max.apply(null, te.map((x) => x.remainMs || 0)) / 60000)
        : 0;
    }
    if (nonTranslationLite.length) {
      res.notes.push("一覧に別モダリティ専用 Lite が残存: " + nonTranslationLite.join(",") + "（候補からは除外済み。active になったら即 429）");
    }
    if (rt.activeModelId && spModelSel && typeof spModelSel.isNonTranslationLiteVariant === "function" &&
        spModelSel.isNonTranslationLiteVariant(rt.activeModelId)) {
      res.notes.push("**active が別モダリティ専用 (" + rt.activeModelId + ")**＝字幕翻訳に不適。これが桶移動と 429 の直接原因");
    }
    if (res.runtime.nonLiteInListCache.length) {
      res.notes.push("listCache に非 Lite が混入: " + res.runtime.nonLiteInListCache.join(","));
    }
    const noKind = Object.keys(rt.excludedMeta || {}).filter((k) => !rt.excludedMeta[k] || !rt.excludedMeta[k].kind);
    if (noKind.length) res.notes.push("excludedMeta.kind 未設定: " + noKind.join(","));
  } else {
    res.runtime = null;
    res.notes.push("sp_gemini_runtime_v1 が無い（未実行 or 消去済み）");
  }
  res.haltEvents = (byStage["halt-reeval"] || []).concat(byStage["debug-halt"] || []).slice(-6);
  res.modelBlockDiag = (byStage["model-exclude-diag"] || []).slice(-6);
  res.modelExcludeSummary = (byStage["model-exclude-summary"] || []).slice(-2);
  res.safetyRecovery = (byStage["gemini-safety-recovery"] || [])
    .concat(byStage["gemini-safety-cue-retry"] || [])
    .slice(-6);

  const cacheKeys = Object.keys(all).filter((k) => k.indexOf("sp_cache_r") === 0);
  /** 判定は全件集合で行う（sample 打ち切りだと「受理したのに未保存」が水増しされる） */
  const cachedCueIdAll = new Set();
  /** cueId -> それを含む桶の model 一覧。モデル切替（rebind）で訳が別桶へ逃げる疑いを確定させる */
  const cueIdBuckets = new Map();
  /**
   * 「ep + cueId」単位の集計。桶キーは episode path を含むので、cueId はエピソードごとに別物。
   * 旧実装は cueId だけで集計していたため、**別エピソードの同一番号を重複保存と数えていた**（誤検知）。
   */
  const epCueBuckets = new Map();
  /**
   * 「path|cueId -> groupKey(rev|engine|style|ctx) -> model 集合」。
   * ここから先は groupKey をまたぐ重複（＝rev / style / engine / ctx の違いによる別桶）と
   * 同一 groupKey 内のモデル違い（＝rebind で本当に同じ訳を別桶へ写した分）を分ける。
   * 実測 2026-11-28: 同じ path+model+ctx1 で entries の違う桶が 2 つ出たが、
   * それは rev か style の違いであり「再翻訳の重複」ではなかった。
   */
  const groupsByPathCue = new Map();
  /** 同一桶（fullKey）内で同一 cueId が持つ lineKey 集合。旧キー残存（prevLines マージ）の検出 */
  const keysByFullCue = new Map();
  /** cueId -> 保存キー部品（桶モデルごと）。表示側キーと突き合わせてズレる field を特定する */
  const partsByCue = new Map();
  res.caches = cacheKeys.map((k) => {
    const p = all[k] || {};
    const lines = p.lines && typeof p.lines === "object" ? p.lines : {};
    const model = p.__model || "(model無し)";
    const shape = parseCacheKeyShape(k);
    const sizeUnits = measureTextUnits(stringifySafe(p));
    const epPath = shape ? shape.path : "(path解析不能)";
    const rev = shape && shape.rev != null ? shape.rev : (p.__revision != null ? p.__revision : null);
    const engine = shape ? shape.engine : (p.__engine || null);
    const style = shape ? shape.style : null;
    const ctx = shape ? shape.ctx : null;
    /**
     * 桶の選定は**キー文字列**で行われる。payload の __model は保存時のセッション値で、
     * 兄弟桶フォールバック／rebind carry-over でキーと食い違うことがある。
     * 「同一 path+model+ctx で桶が 2 つ」の実測異常はこれが疑わしいため両方出す。
     */
    const keyModel = shape ? shape.model : null;
    const modelMismatch = !!(shape && p.__model && keyModel !== p.__model);
    const groupKey = [rev, epPath, engine, style, ctx].join("\x1f");
    const groupModel = keyModel || model;
    const cueIds = [];
    for (const key of Object.keys(lines)) {
      // FIELD_SEP = \x1e。contract 形式 cue|id|start|end|sp|ms と
      // lookup 形式 cue|id|sp|... の両方で parts[1] が cueId
      const parts = String(key).split("\x1e");
      if (parts[0] === "cue" && parts[1]) {
        cueIds.push(parts[1]);
        if (!partsByCue.has(parts[1])) partsByCue.set(parts[1], []);
        const arr = partsByCue.get(parts[1]);
        if (arr.length < 4) arr.push({ model, parts, key: k });
        const epKey = epPath + "\x1e" + parts[1];
        if (!epCueBuckets.has(epKey)) epCueBuckets.set(epKey, []);
        const eb = epCueBuckets.get(epKey);
        if (!eb.includes(groupModel)) eb.push(groupModel);

        const pcKey = epPath + "\x1e" + parts[1];
        if (!groupsByPathCue.has(pcKey)) groupsByPathCue.set(pcKey, new Map());
        const gm = groupsByPathCue.get(pcKey);
        if (!gm.has(groupKey)) gm.set(groupKey, new Set());
        gm.get(groupKey).add(groupModel);

        const fkKey = k + "\x1e" + parts[1];
        if (!keysByFullCue.has(fkKey)) keysByFullCue.set(fkKey, new Map());
        const rowVal = lines[key];
        keysByFullCue.get(fkKey).set(
          key,
          rowVal && typeof rowVal === "object" ? String(rowVal.trans || "") : String(rowVal || "")
        );
      }
    }
    for (const id of cueIds) {
      cachedCueIdAll.add(id);
      if (!cueIdBuckets.has(id)) cueIdBuckets.set(id, []);
      const arr = cueIdBuckets.get(id);
      if (!arr.includes(groupModel)) arr.push(groupModel);
    }
    /** この桶内で同一 cueId に複数 lineKey が付いている件数（旧キー残存） */
    const perCueKeys = new Map();
    for (const id of cueIds) perCueKeys.set(id, (perCueKeys.get(id) || 0) + 1);
    let multiKey = 0;
    let maxKey = 0;
    for (const n of perCueKeys.values()) {
      if (n > 1) multiKey++;
      if (n > maxKey) maxKey = n;
    }
    return {
      key: k,
      rev: rev,
      engine: engine,
      model: model,
      /** キー側モデル（＝実際に選定に使う）と payload __model が食い違ったら true */
      keyModel: keyModel,
      modelMismatch: modelMismatch,
      path: epPath,
      ctx: ctx,
      style: style,
      format: p.__format || null,
      entries: Object.keys(lines).length,
      cueIdCount: cueIds.length,
      /** cueIdCount と entries の差（同一 cueId の複数キー）*/
      multiKeyCues: multiKey,
      maxKeysPerCue: maxKey,
      /** 計測単位を併記（chars=UTF-16 code unit、utf8/utf16 はバイト数の目安） */
      bytes: sizeUnits.utf8,
      chars: sizeUnits.chars,
      utf16Bytes: sizeUnits.utf16,
      cueIdSample: cueIds.slice(0, CUE_SAMPLE)
    };
  });
  res.cacheTotalEntries = res.caches.reduce((n, c) => n + c.entries, 0);
  res.cacheTotalCueIds = cachedCueIdAll.size;
  /**
   * キー側モデルと payload.__model の不一致。一致しているべきで、ずれていると
   * 「同じ条件なのに桶が 2 つ」に見えるうえ、live 桶の特定（バケット選択）も誤る。
   */
  res.modelMismatchBuckets = res.caches.filter((c) => c.modelMismatch).map((c) => ({
    path: c.path,
    ctx: c.ctx,
    rev: c.rev,
    style: c.style,
    keyModel: c.keyModel,
    payloadModel: c.model,
    entries: c.entries
  }));
  if (res.modelMismatchBuckets.length) {
    res.notes.push(
      "**桶キーのモデルと payload.__model の不一致 " + res.modelMismatchBuckets.length + " 個**（" +
      res.modelMismatchBuckets.slice(0, 3).map((m) =>
        (m.path.split("/").pop() || m.path) + " key=" + m.keyModel + " payload=" + m.payloadModel).join(" / ") +
      "）＝carry-over 保存時のメタデータ書き換え。live 桶の判定と重複集計のズレ要因"
    );
  }

  /**
   * エピソード単位の桶まとめ。実重複（同一エピソードで同一 cueId が複数桶）と、
   * 見かけ上の衝突（別エピソードの同一 cueId）を分ける。
   */
  const byPath = new Map();
  for (const c of res.caches) {
    if (!byPath.has(c.path)) byPath.set(c.path, []);
    byPath.get(c.path).push(c);
  }
  /**
   * 重複の分類。
   *  - modelDupe : 同じ (rev, path, engine, style, ctx) で複数 model → **rebind による実重複（整理対象）**
   *  - dimDupe   : model は 1 つだが rev / style / engine / ctx が違う → **設定履歴（整理対象外）**
   */
  const epDupes = new Map();
  let dupeAcrossRevisions = 0;
  let dupeAcrossStyles = 0;
  let dupeAcrossEngines = 0;
  let dupeAcrossCtx = 0;
  let dupeOnlyByDims = 0;
  for (const [pcKey, gm] of groupsByPathCue.entries()) {
    const path = pcKey.slice(0, pcKey.indexOf("\x1e"));
    const revs = new Set();
    const engines = new Set();
    const styles = new Set();
    const ctxs = new Set();
    let modelDupe = false;
    let bucketCount = 0;
    for (const [gk, models] of gm.entries()) {
      const seg = gk.split("\x1f");
      revs.add(seg[0]);
      engines.add(seg[2]);
      styles.add(seg[3]);
      ctxs.add(seg[4]);
      bucketCount += models.size;
      if (models.size > 1) modelDupe = true;
    }
    if (revs.size > 1) dupeAcrossRevisions++;
    if (styles.size > 1) dupeAcrossStyles++;
    if (engines.size > 1) dupeAcrossEngines++;
    if (ctxs.size > 1) dupeAcrossCtx++;
    if (modelDupe) {
      epDupes.set(path, (epDupes.get(path) || 0) + 1);
    } else if (bucketCount > 1) {
      dupeOnlyByDims++;
    }
  }

  /**
   * 同一桶内で同一 cueId に複数 lineKey（prevLines マージで旧キーが残存し続ける）。
   * ここでは**どの field が違うのか**を型分けする。cueId・start・end が同一なのに
   * key が複数あるなら、差は ctxfp（文脈指紋）であり、訳文は同一の可能性が高い。
   * （keyHeads を slice(0,5) だけ見ると、6 番目以降の差は視えないので型分けが必要）
   */
  let multiKeyCues = 0;
  let maxKeysPerCue = 0;
  const multiKeySamples = [];
  const mkProfile = {
    ctxfpOnly: 0,
    ctxfpPresenceMismatch: 0,
    ctxfpValueOnly: 0,
    gcProtectedAliasKeys: 0,
    timeDrift: 0,
    speakerDrift: 0,
    mixed: 0,
    identicalKey: 0,
    unknown: 0,
    lenMismatch: 0,
    transSame: 0,
    transDiffers: 0
  };
  /** 安全に捨てられる見込みの旧キー数（ctxfp 違いかつ訳文が同一のグループから1個残り分を引く） */
  let gcDroppableKeys = 0;
  for (const [fkKey, keyMap] of keysByFullCue.entries()) {
    if (keyMap.size < 2) continue;
    multiKeyCues++;
    if (keyMap.size > maxKeysPerCue) maxKeysPerCue = keyMap.size;
    const lineKeys = Array.from(keyMap.keys());
    const cls = classifyLineKeyVariants(lineKeys, (k) => keyMap.get(k) || "");
    const PROFILE_KEY = {
      ctxfp_only: "ctxfpOnly",
      time_drift: "timeDrift",
      speaker_drift: "speakerDrift",
      mixed: "mixed",
      identical_key: "identicalKey",
      unknown: "unknown"
    };
    const pk = PROFILE_KEY[cls.type] || "unknown";
    mkProfile[pk] += 1;
    if (cls.type === "ctxfp_only") {
      if (cls.fpPresenceMismatch) {
        mkProfile.ctxfpPresenceMismatch += 1;
        // ベースキー別名（Fix 4a）を含む群。安易に消すと救済が死ぬので保護数を数える
        mkProfile.gcProtectedAliasKeys += Math.min(1, lineKeys.length);
      } else if (cls.fpValueDiffers) {
        mkProfile.ctxfpValueOnly += 1;
      }
    }
    // 保持下限は「ベースキー 1 + ctxfpキー 1」。訳文が同一な群だけが削除候補
    if (cls.type === "ctxfp_only" && cls.transSame) {
      const keep = cls.keepAtLeast || 1;
      gcDroppableKeys += Math.max(0, lineKeys.length - keep);
    }
    if (cls.lenMismatch) mkProfile.lenMismatch += 1;
    if (cls.transSame) mkProfile.transSame += 1;
    else mkProfile.transDiffers += 1;
    if (multiKeySamples.length < 6) {
      const sep = fkKey.indexOf("\x1e");
      multiKeySamples.push({
        bucketKey: String(fkKey.slice(0, sep)).slice(0, 120),
        cueId: fkKey.slice(sep + 1),
        keys: keyMap.size,
        variantType: cls.type,
        diffIdx: cls.diffIdx,
        lenMismatch: cls.lenMismatch,
        fpPresenceMismatch: cls.fpPresenceMismatch,
        keepAtLeast: cls.keepAtLeast,
        transSame: cls.transSame,
        transCount: cls.transCount,
        /** 先頭 field だけでなく全 parts を出す（どこが違うかを目視できる） */
        keyParts: lineKeys.slice(0, 3).map((s) => s.split("\x1e"))
      });
    }
  }
  res.cueIdMultiKeySameBucket = multiKeyCues;
  res.maxKeysPerCue = maxKeysPerCue;
  res.multiKeySamples = multiKeySamples;
  res.multiKeyDiffProfile = mkProfile;
  res.multiKeyGcDroppableKeys = gcDroppableKeys;
  if (multiKeyCues > 0) {
    const NON_TYPE = ["lenMismatch", "transSame", "transDiffers", "ctxfpPresenceMismatch", "ctxfpValueOnly", "gcProtectedAliasKeys"];
    const dom = Object.keys(mkProfile)
      .filter((k) => !NON_TYPE.includes(k))
      .sort((a, b) => mkProfile[b] - mkProfile[a])[0];
    res.notes.push(
      "lineKey 多重保存 " + multiKeyCues + " cue（最大 " + maxKeysPerCue + " key）／差の種類: " +
        dom + "=" + mkProfile[dom] +
        "（ctxfp: 有無違い=" + mkProfile.ctxfpPresenceMismatch + "※ベースキー別名は Fix 4a の救済なので削除禁止 / 値だけ違い=" + mkProfile.ctxfpValueOnly + "）、" +
        "訳文同一 " + mkProfile.transSame + " / 訳文相違 " + mkProfile.transDiffers +
        "。訳文同一＋ctxfp 違いだけの群から " + gcDroppableKeys + " キーが削除候補（ベース1+ctxfp1は必ず保持。未実施）"
    );
  }
  res.dupeAcrossRevisions = dupeAcrossRevisions;
  res.dupeAcrossStyles = dupeAcrossStyles;
  res.dupeAcrossEngines = dupeAcrossEngines;
  res.dupeAcrossCtx = dupeAcrossCtx;
  res.dupeOnlyByDims = dupeOnlyByDims;
  res.cacheEpisodes = Array.from(byPath.entries())
    .map(([path, rows]) => ({
      path,
      buckets: rows.map((r) => ({
        model: r.model,
        engine: r.engine,
        ctx: r.ctx,
        style: r.style,
        entries: r.entries,
        bytes: r.bytes
      })),
      bucketCount: rows.length,
      bytes: rows.reduce((n, r) => n + r.bytes, 0),
      dupedCues: epDupes.get(path) || 0
    }))
    .sort((a, b) => b.dupedCues - a.dupedCues || b.bytes - a.bytes);
  /** rebind による実重複（同一 groupKey で複数 model）＝spgtPruneStaleBuckets の対象 */
  res.cueIdInMultiBuckets = Array.from(epDupes.values()).reduce((n, v) => n + v, 0);
  /** ep+cueId 単位（rev/style/engine/ctx を問わない）。旧 cueIdInMultiBuckets はこれを使っていた */
  res.cueIdInMultiBucketsByPath = Array.from(epCueBuckets.values()).filter((v) => v.length > 1).length;
  /** cueId 単位のカウント（旧来） */
  res.cueIdInMultiBucketsNaive = Array.from(cueIdBuckets.values()).filter((v) => v.length > 1).length;
  res.crossEpisodeCueIdCollisions = Math.max(
    0,
    res.cueIdInMultiBucketsNaive - res.cueIdInMultiBucketsByPath
  );
  res.cacheTotalBytes = res.caches.reduce((n, c) => n + c.bytes, 0);
  res.cacheTotalChars = res.caches.reduce((n, c) => n + (c.chars || 0), 0);
  res.cacheTotalUtf16 = res.caches.reduce((n, c) => n + (c.utf16Bytes || 0), 0);
  /**
   * cacheTotalBytes は名称互換のまま単位を UTF-8 に変更した（旧 capture では chars=UTF-16 code unit）。
   * 古い capture JSON と数値を比べたときに誤読されないよう、単位を別キーで宣言する。
   */
  res.cacheTotalBytesUnit = "utf8";

  /**
   * storage の内訳。桶（訳キャッシュ）以外に diag ログが効いているかを数える。
   * 実測 2026-11-28: bytesInUse 6.44 MiB / cache 推定 4.93M chars → 単位が異なるため、
   * 「桶が何割を占めるか」を同じ単位で出さないと判断を誤る。
   */
  const diagLogsUnits = measureTextUnits(stringifySafe(all.sp_diag_logs_v1));
  const diagCaptureUnits = measureTextUnits(stringifySafe(all.sp_diag_capture_v1));
  const runtimeUnits = measureTextUnits(stringifySafe(all.sp_gemini_runtime_v1));
  res.storageFootprint = {
    bytesInUse: typeof res.storageBytesInUse === "number" ? res.storageBytesInUse : null,
    cacheUtf8: res.cacheTotalBytes,
    cacheChars: res.cacheTotalChars,
    cacheUtf16: res.cacheTotalUtf16,
    diagLogsUtf8: diagLogsUnits.utf8,
    diagLogsEntries: (all.sp_diag_logs_v1 && Array.isArray(all.sp_diag_logs_v1.logs)) ? all.sp_diag_logs_v1.logs.length : 0,
    diagCaptureUtf8: diagCaptureUnits.utf8,
    runtimeUtf8: runtimeUnits.utf8,
    /** bytesInUse から既知分を差し引いた残り（設定・その他キー、単位差の誤差を含む） */
    residualUtf8: Math.max(
      0,
      (typeof res.storageBytesInUse === "number" ? res.storageBytesInUse : 0) -
        (res.cacheTotalBytes + diagLogsUnits.utf8 + diagCaptureUnits.utf8 + runtimeUnits.utf8)
    )
  };
  if (res.storageFootprint.bytesInUse > 0) {
    const known = res.storageFootprint.cacheUtf8 + res.storageFootprint.diagLogsUtf8 +
      res.storageFootprint.diagCaptureUtf8 + res.storageFootprint.runtimeUtf8;
    const cachePct = Math.round((res.storageFootprint.cacheUtf8 / (known || 1)) * 1000) / 10;
    const diagPct = Math.round(((res.storageFootprint.diagLogsUtf8 + res.storageFootprint.diagCaptureUtf8) / (known || 1)) * 1000) / 10;
    res.storageFootprint.cacheSharePct = cachePct;
    res.storageFootprint.diagSharePct = diagPct;
    res.notes.push(
      "storage 内訳（UTF-8 換算）: 桶 " + Math.round(res.storageFootprint.cacheUtf8 / 1024) + " KiB（" + cachePct +
        "%）/ diag ログ " + Math.round((res.storageFootprint.diagLogsUtf8 + res.storageFootprint.diagCaptureUtf8) / 1024) +
        " KiB（" + diagPct + "%、" + res.storageFootprint.diagLogsEntries + " 件）/ runtime " +
        Math.round(res.storageFootprint.runtimeUtf8 / 1024) + " KiB。実測 bytesInUse=" +
        Math.round(res.storageFootprint.bytesInUse / 1024) + " KiB（単位は Chrome 実装依存）"
    );
    if (diagPct >= 30) {
      res.notes.push(
        "diag ログが占有の " + diagPct + "% を占める。採取を終えるなら sp_diag を OFF にすると" +
        " storage を最も大きく空けられる（桶の訳ではない）"
      );
    }
  }

  /**
   * 実際に読んでいる桶（セッションの cache token）がストレージに実在するか。
   * トークンは gemini_active_model（無ければ既定 Lite）で決まる一方、
   * 503 で全候補が除外されると active=null → 既定 Lite のトークンになる。
   * その名前の桶が存在しないと、保存済みの訳は 1 件も参照できない（＝原文のまま）。
   * ※ cache-load の cacheKey は clipDiag(80字) でモデル部に届かないため使わない。
   */
  const tokEntries = byStage["cache-token"] || [];
  const lastTok = tokEntries.length ? tokEntries[tokEntries.length - 1] : null;
  let liveToken = lastTok && lastTok.cacheToken ? String(lastTok.cacheToken) : null;
  let tokenSource = liveToken ? "cache-token" : null;
  if (!liveToken) {
    // cache-token が出ていない環境では、送信実測のモデルを代替指標にする
    // （requestModel は gemini_active_model と同一値。推定であることを tokenSource で示す）
    const sendEntries = byStage["batch-send"] || [];
    for (let i = sendEntries.length - 1; i >= 0; i--) {
      const m = sendEntries[i] && sendEntries[i].model;
      if (typeof m === "string" && m) {
        liveToken = m;
        tokenSource = "batch-send(推定)";
        break;
      }
    }
  }
  const liveBucketRow = liveToken ? res.caches.find((c) => c.model === liveToken) : null;
  res.liveBucket = {
    cacheToken: liveToken,
    tokenSource,
    sessionCacheModel: lastTok && lastTok.sessionCacheModel ? lastTok.sessionCacheModel : null,
    activeModelId: lastTok && lastTok.activeModelId != null ? lastTok.activeModelId : null,
    rebind: !!(lastTok && lastTok.rebind === true),
    skipRebindReason: lastTok && lastTok.skipRebindReason ? lastTok.skipRebindReason : null,
    bucketExists: !!liveBucketRow,
    bucketEntries: liveBucketRow ? liveBucketRow.entries : 0,
    tokenSamples: tokEntries.slice(-3).map((e) => e.cacheToken || null)
  };
  if (liveToken && !liveBucketRow) {
    res.notes.push(
      "**live 桶 \"" + liveToken + "\" がストレージに存在しない**＝保存済み " + cachedCueIdAll.size +
        " 件を 1 件も読めない（モデル切替/halt でトークンだけ変わった状態）。rebind 時のメモリ保持では救えない"
    );
  } else if (!liveToken) {
    /**
     * 「live 桶が特定できない」には 2 種類ある。render が流れているなら content は生存で、
     * **単にこの窓で送信/rebind が起きなかっただけ**（＝旧文言の「content.js が古い」は誤誘導）。
     */
    const alive = !!(res.diagFreshness && (res.diagFreshness.renderEntries || 0) > 0);
    if (alive) {
      res.notes.push(
        "live 桶を確定できません（この窓に cache-token / batch-send が無い）＝**content は生存**" +
        "（render " + res.diagFreshness.renderEntries + " 件）。送信もモデル切替も無かったためで、" +
        "桶キーは page の `__spDebugCueCache().session.cacheKey` で確定する"
      );
    } else {
      res.notes.push(
        "live 桶を特定できません（cache-token / batch-send / render が全て無し）＝" +
        "拡張再読込後にページを reload していない可能性（`diagFreshness.suspect` を見る）"
      );
    }
  }
  if (tokenSource === "batch-send(推定)") {
    res.notes.push("cache-token ログが無く、batch-send のモデル(" + liveToken + ")から live 桶を推定しました");
  }
  res.cacheLoads = (byStage["cache-load"] || []).slice(-4).map((e) => ({
    ts: new Date(e.ts).toISOString(),
    loadedCount: e.loadedCount,
    cueMapSizeAfter: e.cueMapSizeAfter,
    holdSizeAfter: e.holdSizeAfter,
    loadFollowedRebind: e.loadFollowedRebind,
    loadDurationMs: e.loadDurationMs,
    /** 3a: 兄弟桶フォールバックが発火したかどうか */
    fallbackFrom: e.fallbackFrom || null,
    fallbackModel: e.fallbackModel || null
  }));
  const fb = res.cacheLoads.filter((e) => e.fallbackFrom);
  if (fb.length) {
    res.notes.push("兄弟桶フォールバック発火 " + fb.length + " 件（from " + (fb[fb.length - 1].fallbackModel || "?") + "）＝桶モデルがずれていたが訳は復活している");
  }
  /**
   * キャッシュ保存失敗（quota 含む）。旧実装は console.warn のみで capture にも出ず、
   * 「受理したのに保存されていない」層の原因を確定できなかった。
   */
  /** SW 内の同一 RPC フォールバック応答を受理した実績（model_mismatch 誤破棄の対策） */
  const fbAccepts = byStage["model-fallback-accept"] || [];
  res.modelFallbackAccept = {
    events: fbAccepts.length,
    cues: fbAccepts.reduce((n, e) => n + (e.cueCount || 0), 0),
    pairs: fbAccepts.slice(-4).map((e) => String(e.requestModel || "?") + "→" + String(e.usedModel || "?")),
    last: fbAccepts.slice(-2)
  };
  if (fbAccepts.length) {
    res.notes.push(
      "SW フォールバック受理 " + fbAccepts.length + " 件 / " + res.modelFallbackAccept.cues +
        " 行（例 " + res.modelFallbackAccept.pairs[0] +
        "）＝model_mismatch で捨てずに受理した。再 RPC を節約できている"
    );
  }
  const saveFails = byStage["cache-save-fail"] || [];
  res.cacheSaveFailures = saveFails.slice(-5);
  if (saveFails.length) {
    const lastFail = saveFails[saveFails.length - 1];
    res.notes.push(
      "**cache 保存失敗 " + saveFails.length + " 件**（直近 " +
        (lastFail.quotaExceeded ? "QUOTA（storage.local 満杯）" : (lastFail.name || lastFail.message || "?")) +
        " / lines=" + lastFail.lines + " bytes=" + lastFail.bytes +
        "）＝訳はメモリにのみ残りリロードで消える。spgtPruneStaleBuckets()（dry-run 既定）で整理候補"
    );
  }
  res.cacheBuckets = res.caches.map((c) => ({
    model: c.model,
    keyModel: c.keyModel,
    modelMismatch: c.modelMismatch,
    path: c.path,
    rev: c.rev,
    engine: c.engine,
    style: c.style,
    ctx: c.ctx,
    entries: c.entries,
    cueIdCount: c.cueIdCount,
    multiKeyCues: c.multiKeyCues,
    maxKeysPerCue: c.maxKeysPerCue,
    bytes: c.bytes,
    chars: c.chars,
    utf16Bytes: c.utf16Bytes,
  }));
  const cachedCueIds = cachedCueIdAll;

  /**
   * 律速の切り分け。「窓が足りない」のか「1件が遅い／同時数1」なのかを数値で決める。
   * ※ sp_diag_logs_v1 は 500 件 FIFO なので、ここで出す件数は総数ではなく観測窓内。
   */
  const sends = byStage["batch-send"] || [];
  const lats = (byStage["batch-latency"] || []).filter((e) => typeof e.elapsedMs === "number");
  const spanMs = logs.length > 1 ? logs[logs.length - 1].ts - logs[0].ts : 0;
  const spanMin = spanMs > 0 ? spanMs / 60000 : 0;
  const latArr = lats.map((e) => e.elapsedMs).sort((a, b) => a - b);
  /**
   * 全ログ窓（span）で割ると、開いていただけ待った時間で薄まって送信レートが
   * 実態より低く出ます（実測: span=1595s で sends/min=0.1 だが受理 72 cue は
   * 20 行上限では作れない＝活動が時間帯に固まっている）。
   * そこで batch-send / batch-accept の出現区間だけで割った値も併記します。
   */
  const actTs = sends.concat(byStage["batch-accept"] || [], byStage["batch-partial-accept"] || [])
    .map((e) => (typeof e.ts === "number" ? e.ts : null))
    .filter((n) => n != null);
  const activeSpanSec = actTs.length > 1 ? (Math.max.apply(null, actTs) - Math.min.apply(null, actTs)) / 1000 : 0;
  const activeMin = activeSpanSec > 0 ? activeSpanSec / 60 : 0;
  res.throughput = {
    logSpanSec: Math.round(spanMs / 1000),
    sendEvents: sends.length,
    acceptEvents: (byStage["batch-accept"] || []).length,
    partialEvents: (byStage["batch-partial-accept"] || []).length,
    acceptedCueCountInWindow: acceptedCueIds.size,
    acceptedCuesPerMin: spanMin > 0 ? Math.round((acceptedCueIds.size / spanMin) * 10) / 10 : null,
    sendsPerMin: spanMin > 0 ? Math.round((sends.length / spanMin) * 10) / 10 : null,
    activeSpanSec: Math.round(activeSpanSec),
    sendsPerActiveMin: activeMin > 0 ? Math.round((sends.length / activeMin) * 10) / 10 : null,
    acceptedCuesPerActiveMin:
      activeMin > 0 ? Math.round((acceptedCueIds.size / activeMin) * 10) / 10 : null,
    maxCueCountPerSend: sends.reduce((m, e) => Math.max(m, typeof e.cueCount === "number" ? e.cueCount : 0), 0),
    latencyMs: latArr.length
      ? {
          n: latArr.length,
          p50: latArr[Math.floor(latArr.length / 2)],
          max: latArr[latArr.length - 1],
          timeoutHits: lats.filter((e) => e.timeoutMs && e.elapsedMs >= e.timeoutMs).length
        }
      : null,
    lastSends: sends.slice(-6).map((e) => ({
      cueCount: e.cueCount,
      coalescedJobs: e.coalescedJobs,
      queueUrgent: e.queueUrgent,
      queueFuture: e.queueFuture,
      activeBatches: e.activeBatches,
      minuteSendsUsed: e.minuteSendsUsed,
      minuteCap: e.minuteCap,
      sendPauseRemainMs: e.sendPauseRemainMs,
      model: e.model
    }))
  };
  if (sends.length) {
    // 1 送信あたり行数。小さいまま分辺り上限に当たっているなら、律速は「送信組立て」側
    // （urgent の小バッチ分裂）。実測 2026-11-28: cueCount 1〜4 / queueUrgent 12 / minuteSendsUsed 4。
    const cueCounts = sends.map((e) => e.cueCount).filter((n) => typeof n === "number");
    res.throughput.meanCueCountPerSend = cueCounts.length
      ? Math.round((cueCounts.reduce((a, b) => a + b, 0) / cueCounts.length) * 10) / 10
      : null;
    const capBind = sends.some(
      (e) => typeof e.minuteSendsUsed === "number" && typeof e.minuteCap === "number" && e.minuteSendsUsed >= e.minuteCap
    );
    const backlog = sends.some((e) => (e.queueFuture || 0) > 0 || (e.queueUrgent || 0) > 0);
    const allEmpty = sends.every((e) => (e.queueFuture || 0) === 0 && (e.queueUrgent || 0) === 0);
    if (capBind && backlog && res.throughput.meanCueCountPerSend != null && res.throughput.meanCueCountPerSend < 6) {
      res.notes.push(
        "律速候補: 送信組立て（1送信あたり平均 " + res.throughput.meanCueCountPerSend +
        " 行で minuteCap 到達）→ 行数の合流（collectNextBatchItems）が効く"
      );
    }
    if (capBind) res.notes.push("律速候補: 分辺り送信上限（minuteSendsUsed が minuteCap に到達）→ 間隔・同時数が効く");
    if (backlog) res.notes.push("律速候補: キューに残積＝同時数(既定1)か1件あたりレイテンシが律速。窓の拡幅では解消しない");
    if (allEmpty) res.notes.push("キュー残積ゼロ＝窓内に未訳候補が積まれていない（トラック未読込 or 訳済み）→ 窓・バッチ拡幅は無効");
    if (res.throughput.latencyMs) {
      // timeoutMs は batch-latency 側の値を使う（lastSends に含めていないためここで取る）。
      // 以前は lastSends[0].timeoutMs が undefined → 0 と比較して常に警告が出ていた（誤検知）。
      const timeoutRef = lats.reduce((m, e) => Math.max(m, typeof e.timeoutMs === "number" ? e.timeoutMs : 0), 0);
      if (timeoutRef > 0 && res.throughput.latencyMs.p50 >= timeoutRef * 0.8) {
        res.notes.push("1件あたりのレイテンシ(" + res.throughput.latencyMs.p50 + "ms)がタイムアウト設定(" + timeoutRef + "ms)に近い → バッチ行数を増やすと逆効果");
      }
    }
  } else if (acceptedCueIds.size > 0) {
    res.notes.push(
      "batch-send が 0 件なのに受理 cue が " + acceptedCueIds.size + " 件＝**タブの content.js が古い**（ページ側も再読込が必要。送信レイテンシとキュー残積が測れていません）"
    );
  } else {
    res.notes.push("batch-send ログが無い＝送信が発生していません（無音）");
  }
  if (sends.length && res.throughput.maxCueCountPerSend > 0 &&
      acceptedCueIds.size > sends.length * res.throughput.maxCueCountPerSend) {
    res.notes.push(
      "行数計算が不整合: 受理 " + acceptedCueIds.size + " cue > 送信 " + sends.length +
      " 件 × 最大 " + res.throughput.maxCueCountPerSend +
      " 行/cue。batch-send が FIFO で追い出されている（sendsPerMin は過小評価）か、遅延到着（late batch）で受理している"
    );
  }
  /**
   * 「遅い」を数値で確定させる。render は shownCueIds + translatedFlags を
   * 1.2 秒間隔で出すので、cue 単位で「初めて映った時刻」と
   * 「訳が付き始めた時刻」の差 = 体感遅延になる。
   * 最後まで付かない cue は遅延ではなく欠落として別扱いする。
   */
  const cueTrace = {};
  let delayMetric = "translatedFlags";
  for (const e of byStage.render || []) {
    const ids = Array.isArray(e.shownCueIds) ? e.shownCueIds : [];
    const flags = Array.isArray(e.translatedFlags) ? e.translatedFlags : [];
    const outs = Array.isArray(e.resolveOutcomes) ? e.resolveOutcomes : null;
    if (outs) delayMetric = "resolveOutcomes";
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) continue;
      const row = cueTrace[id] || (cueTrace[id] = { firstSeen: e.ts, firstTranslated: null, samples: 0, untranslated: 0, lastKeyParts: null });
      row.samples++;
      /**
       * 「訳が解決できたか」が正しい信号。
       * translatedFlags は isDisplayTranslatedViaHold（表示ホールド用）で、
       * キャッシュ訳があっても false になり得る → 旧実装は stuck を過大計上していた。
       */
      const hit = outs ? outs[i] === "hit" : flags[i] === true;
      const kp = Array.isArray(e.keyParts) ? e.keyParts[i] : null;
      if (kp) row.lastKeyParts = kp;
      if (hit) {
        if (row.firstTranslated == null) row.firstTranslated = e.ts;
      } else {
        row.untranslated++;
      }
    }
  }
  const lags = Object.keys(cueTrace)
    .filter((k) => cueTrace[k].firstTranslated != null)
    .map((k) => cueTrace[k].firstTranslated - cueTrace[k].firstSeen)
    .sort((a, b) => a - b);
  const stuck = Object.keys(cueTrace)
    .filter((k) => cueTrace[k].firstTranslated == null && cueTrace[k].untranslated >= 3)
    .map((k) => ({ cueId: k, untranslatedSamples: cueTrace[k].untranslated, firstSeen: new Date(cueTrace[k].firstSeen).toISOString() }));
  res.delay = {
    metric: delayMetric,
    renderSamples: (byStage.render || []).length,
    trackedCues: Object.keys(cueTrace).length,
    resolvedWithLag: lags.length,
    lagMs: lags.length
      ? { p50: lags[Math.floor(lags.length / 2)], max: lags[lags.length - 1], mean: Math.round(lags.reduce((a, b) => a + b, 0) / lags.length) }
      : null,
    stuckCues: stuck.slice(0, 20),
    stuckCount: stuck.length
  };
  if (stuck.length) {
    res.notes.push("訳が最後まで付かない cue が " + stuck.length + " 件＝遅延ではなく欠落。triage の層を見る");
  }
  if (lags.length && res.delay.lagMs.p50 > 4000) {
    res.notes.push("訳が付くまでの中央値 " + res.delay.lagMs.p50 + "ms は 1 サブタイトル表示時間より長い → 遅延が体感される");
  }
  if (!lags.length && !stuck.length) {
    res.notes.push("render で訳なしの観測なし＝この採取自体は正常（遅延も欠落も見ていない）");
  }

  const targetSet = new Set();
  if (res.untranslated && Array.isArray(res.untranslated.items)) {
    for (const r of res.untranslated.items) if (r && r.cueId) targetSet.add(r.cueId);
  }
  let renderEmptyActive = 0;
  for (const e of byStage["render-empty"] || []) {
    for (const c of e.activeCues || []) {
      if (c && c.cueId && c.stored === false) {
        targetSet.add(c.cueId);
        renderEmptyActive++;
      }
    }
  }
  for (const id of partialMissing) targetSet.add(id);
  // render で最後まで訳が付かなかった cue も対象に含める
  // （untranslated-report が無い環境でも欠落 cue を確定できるようにするため）
  for (const s of stuck) targetSet.add(s.cueId);
  res.triageTargetSources = {
    untranslatedReport: res.untranslated && res.untranslated.items ? res.untranslated.items.length : 0,
    renderEmptyActive,
    partialMissing: partialMissing.size,
    renderStuck: stuck.length
  };
  const targets = Array.from(targetSet);
  if (!targets.length) {
    res.notes.push(
      "欠落 cue を特定できません（report 空・activeCues の stored=false 無し・partial なし・stuck なし）" +
        "＝この採取では字幕は最終的に全て付いています。遅れを見るなら 1) 拡張を再読込（untranslated-report の自動送出は再読込後から）" +
        " 2) 再生を 30 秒以上続けてから capture、の順で再取得してください"
    );
  }
  /**
   * 「活きている桶」の基準モデル。
   * active が halt で null になっても、セッションが読むのは cacheToken（既定 Lite 等）なので
   * cache-token を優先する。active だけを見ると orphan が 0 に化ける（実測で起きた）。
   */
  const bucketModelRef =
    res.liveBucket && res.liveBucket.cacheToken
      ? res.liveBucket.cacheToken
      : res.runtime && res.runtime.activeModelId
        ? res.runtime.activeModelId
        : null;
  if (!bucketModelRef) {
    res.notes.push("live 桶を特定できません（active も cache-token も無し）＝orphan 判定は不能");
  }
  const activeModelNow = bucketModelRef;
  /**
   * 層名は keyDiff の絞り込みにも使う共有定数（文字列リテラルの打ち間違いで
   * 「D 層を広げる」はずが効かない、という事故を防ぐ）。
   */
  const LAYER_SAVED_NOT_SHOWN = "D_保存済みで未描画";
  const LAYER_ACCEPTED_NOT_SAVED = "C_受理したが未保存";
  const LAYER_SENT_FAILED = "B_送信したが失敗";
  const LAYER_NO_SEND_HISTORY = "A_送信履歴なし";
  const TRIAGE_LIMIT = typeof o.triageLimit === "number" ? o.triageLimit : 80;
  res.triage = targets.slice(0, TRIAGE_LIMIT).map((cueId) => {
    const inCache = cachedCueIds.has(cueId);
    const accepted = acceptedCueIds.has(cueId);
    const failed = failedCueIds.has(cueId) || partialMissing.has(cueId);
    const models = cueIdBuckets.get(cueId) || [];
    let layer;
    if (inCache) layer = LAYER_SAVED_NOT_SHOWN;
    else if (accepted) layer = LAYER_ACCEPTED_NOT_SAVED;
    else if (failed) layer = LAYER_SENT_FAILED;
    else layer = LAYER_NO_SEND_HISTORY;
    return {
      cueId,
      inCache,
      accepted,
      failed,
      layer,
      /** その訳が実際に保存されている桶のモデル（rebind 喪失の確定用） */
      cachedInModels: models,
      inActiveBucket: activeModelNow ? models.includes(activeModelNow) : null
    };
  });
  /**
   * D 層のうち、active モデルの桶に無いもの＝「訳はあるが今のセッションからは見えない」。
   * キャッシュ桶キーはモデル名を含むため、モデル切替＝rebind で以前の下訳が無関係扱いになる。
   */
  res.bucketOrphans = res.triage
    .filter((r) => r.layer === "D_保存済みで未描画" && r.inActiveBucket === false)
    .map((r) => ({ cueId: r.cueId, cachedInModels: r.cachedInModels }));
  if (res.bucketOrphans.length) {
    res.notes.push(
      "D層のうち " + res.bucketOrphans.length + " 件が active(" + activeModelNow + ") の桶に其它在" +
        "＝モデル切替(rebind)で下訳が別桶へ逃げて描画不能被疑い。窓・バッチ・同時数では直らない"
    );
  }
  /**
   * A案（保存時 prune）の実績。旧 ctxfp 世代が実際に減っているか／減っていないかを区別する。
   * removed が 0 なのに multiKeyCues が大きいままなら、書き込み側がまだ動いていない（＝拡張未再読込）。
   */
  const fpPrunes = byStage["cache-fp-prune"] || [];
  res.cacheFpPrune = {
    events: fpPrunes.length,
    removed: fpPrunes.reduce((n, e) => n + (e.removed || 0), 0),
    sameTrans: fpPrunes.reduce((n, e) => n + (e.removedSameTrans || 0), 0),
    overCapCues: fpPrunes.reduce((n, e) => n + (e.overCapCues || 0), 0),
    keptAlias: fpPrunes.reduce((n, e) => n + (e.keptAlias || 0), 0),
    last: fpPrunes.slice(-2)
  };
  if (fpPrunes.length) {
    res.notes.push(
      "A案 prune 発火 " + fpPrunes.length + " 回（同じ訳の旧 ctxfp 世代 " + res.cacheFpPrune.removed +
        " 行を削除 / ベース別名保持 " + res.cacheFpPrune.keptAlias +
        " / 上限超過だが訳違いで保持 " + res.cacheFpPrune.overCapCues +
        "）＝保存側で蓄積が止まっている"
    );
  } else if (res.cueIdMultiKeySameBucket > 0) {
    /**
     * 実測 2026-11-29: ④/⑤/⑥のいずれも発火 0 件。A案は「同じ訳の別 ctxfp 世代を
     * **今回書き直す**瞬間だけ」動く設計なので、0 件は概ね想定どおり。
     * 旧文言（「保存側が動いていない」）は拡張未再読込を疑わせて誤誘導だった。
     */
    res.notes.push(
      "cache-fp-prune 0 件は**概ね想定どおり**（発火＝同じ訳の別 ctxfp 世代を今回書き直す瞬間のみ）。" +
      "多重 lineKey " + res.cueIdMultiKeySameBucket + " 件の内訳: ベース別名 " +
      (res.multiKeyDiffProfile ? res.multiKeyDiffProfile.ctxfpPresenceMismatch : 0) +
      " 件（Fix 4a で削除禁止）／削除候補 " + (res.multiKeyGcDroppableKeys || 0) +
      " 件のみ。桶肥大の主因は跨モデル重複なので、容量を空けるなら `spgtPruneStaleBuckets`（dry-run→apply）側"
    );
  }
  /**
   * 受理済み訳の保存スキップ（レビュー 2026-11-28 派生バグ）。
   * 従来は無言 return だった経路を stage=pre/post と理由で可視化する。
   * 「C_受理したが未保存」層の確定に使う（＝訳がメモリにしか無い）。
   */
  const saveSkips = byStage["cache-save-skipped-stale-session"] || [];
  res.cacheSaveSkipped = {
    events: saveSkips.length,
    pre: saveSkips.filter((e) => e.phase === "pre").length,
    post: saveSkips.filter((e) => e.phase === "post").length,
    droppedEntries: saveSkips.reduce((n, e) => n + (e.droppedEntries || 0), 0),
    reasons: saveSkips.reduce((m, e) => {
      const k = e.reason || "unknown";
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {}),
    last: saveSkips.slice(-2)
  };
  if (saveSkips.length) {
    res.notes.push(
      "保存スキップ（受理済みだが桶に載らない）" + saveSkips.length + " 件 / 落ちた訳 " +
      res.cacheSaveSkipped.droppedEntries + " 行。理由: " +
      Object.keys(res.cacheSaveSkipped.reasons)
        .map((k) => k + "=" + res.cacheSaveSkipped.reasons[k])
        .join(" / ")
    );
    /** cache_key_moved は新 code では発生しない（旧桶へ書いて救う）。出たら content.js 未更新の確定証拠 */
    if (res.cacheSaveSkipped.reasons.cache_key_moved) {
      res.notes.push(
        "cache_key_moved が観測された＝**content.js が本修正前**（ページ reload / 拡張再読込が必要）。" +
        "この経路は受理済みの訳を捨てています（実測 613 行）"
      );
    }
  }
  /** 救済側の計数（cache_key_moved が 0 になったことをここで確認する） */
  const saveRecovers = byStage["cache-save-recovered"] || [];
  res.cacheSaveRecovered = {
    events: saveRecovers.length,
    pre: saveRecovers.filter((e) => e.phase === "pre").length,
    post: saveRecovers.filter((e) => e.phase === "post").length,
    savedEntries: saveRecovers.reduce((n, e) => n + (e.entries || 0), 0),
    last: saveRecovers.slice(-2)
  };
  if (saveRecovers.length) {
    res.notes.push(
      "桶の移動時に旧桶へ保存して救済: " + saveRecovers.length + " 回 / " +
      res.cacheSaveRecovered.savedEntries + " 行（この経路で訳は失われていない）"
    );
  }
  if (res.cueIdInMultiBuckets > 0) {
    const top = res.cacheEpisodes.filter((e) => e.dupedCues > 0).slice(0, 3);
    res.notes.push(
      "実重複(rebind) " + res.cueIdInMultiBuckets + " 件＝同一 (rev,path,engine,style,ctx) で複数 model に同じ訳" +
        "。整理対象。上位: " + top.map((e) => e.path + "=" + e.dupedCues).join(" / ")
    );
  }
  /** 設定履歴による重複は整理しない。件数の内訳を出して誤解を防ぐ */
  if (res.dupeOnlyByDims > 0 || res.dupeAcrossRevisions > 0 || res.dupeAcrossStyles > 0 || res.dupeAcrossCtx > 0) {
    res.notes.push(
      "設定差の重複 " + res.dupeOnlyByDims + " 件（rev 違い " + res.dupeAcrossRevisions +
        " / style 違い " + res.dupeAcrossStyles + " / engine 違い " + res.dupeAcrossEngines +
        " / ctx 違い " + res.dupeAcrossCtx + "）＝整理対象外。過去の設定で別桶になっただけ"
    );
  }
  if (res.crossEpisodeCueIdCollisions > 0) {
    res.notes.push(
      "別エピソード同一 cueId の見かけ衝突 " + res.crossEpisodeCueIdCollisions +
        " 件（旧 multiBucketCues に混入していた。整理対象ではない）"
    );
  }
  /**
   * 同一桶内で同一 cueId に複数 lineKey が残る状態。
   * 保存が `{...prevLines, ...merged.lines}` のマージなので**古いキーが消えない**。
   * cues.xml の時刻が再生ごとにずれる（live stream 系）と同一 cueId に新旧キーが積まれ、
   * 表示側が作ったキーが古い方と一致しないと hit しない（＝D 層に化ける）。
   */
  if (res.cueIdMultiKeySameBucket > 0) {
    const s = res.multiKeySamples[0];
    res.notes.push(
      "**同一桶内で cueId 1 つに複数 lineKey " + res.cueIdMultiKeySameBucket + " 件**（最大 " +
      res.maxKeysPerCue + " キー／例 cueId=" + (s ? s.cueId : "?") + " keys=" + (s ? s.keys : "?") +
      "）＝prevLines マージで旧キーが残存。KEYDIFF の savedSideSample.parts と表示側 parts を比べてどちらが生きているか確定"
    );
  }
  /** storage.local は unlimitedStorage 無しの構成（=10 MiB 上限）。使用量過半なら保存失敗リスク */
  if (typeof res.storageBytesInUse === "number" && res.storageBytesInUse > 0.7 * STORAGE_LOCAL_QUOTA_BYTES) {
    res.notes.push(
      "storage.local 使用 " + Math.round(res.storageBytesInUse / 1024 / 1024 * 10) / 10 + " MiB／上限 10 MiB" +
        " → 保存が失敗しても翻訳がメモリにしか無い（リロードで消える）。バナー文言は未変更のまま要確認"
    );
  } else if (res.cacheTotalBytes > 0) {
    res.notes.push(
      "桶合計 " + res.cacheBuckets.length + " 個 / 推定 " + Math.round(res.cacheTotalBytes / 1024) + " KiB / 実使用 " +
        (typeof res.storageBytesInUse === "number" ? Math.round(res.storageBytesInUse / 1024) + " KiB" : "?")
    );
  }
  /**
   * 「訳がキャッシュにあるのに hit しない」の直接原因を特定する。
   * 表示側が作った検索キーと、保存されているキーを field 単位で突き合わせる。
   * ズレが start/end なら時刻の丸め差、ctxfp なら文脈指紋の差、
   * 長さ差ならキー構成そのものの違い（＝契約の食い違い）を意味する。
   */
  const stuckIdSet = new Set(stuck.map((s) => s.cueId));
  /**
   * 従来は `r.inCache && stuck` のみ。そのため「stuck ではないが未描画（D 層）」の行は
   * **一度も比較されていなかった**（実測 2026-11-28: TRIAGE 1 件に対し KEYDIFF.checked=0）。
   * D 層へ広げ、さらに「対象件数」と「実際に比較できた件数」を分ける
   * ＝ 0 件（差が無い）と 比較不能（表示側にキーが無い）を混同しないため。
   */
  /**
   * ctxfp 文字列から prior / following の ID 列を取り出す（content.js の
   * `splitCtxFingerprintLists` と同じ規則）。④ `isFingerprintWindowDrift`
   * （`content.js:1854`）が following を **stored ⊑ display の単方向しか許さない**ため、
   * そのゲートを SW 側で再現して「どの条件で落ちたか」を名指しする。
   */
  const fpLists = (parts) => {
    const idx = Array.isArray(parts) ? parts.indexOf("ctxfp") : -1;
    if (idx < 0 || idx + 1 >= parts.length) return null;
    const seg = String(parts[idx + 1]).split(":");
    if (seg.length < 3 || !/^ctxp\d+$/.test(seg[0])) return null;
    const prior = [];
    const following = [];
    for (const row of seg.slice(2).join(":").split("|").filter(Boolean)) {
      const cut = row.lastIndexOf(":");
      const id = cut >= 0 ? row.slice(0, cut) : row;
      const role = cut >= 0 ? row.slice(cut + 1) : "";
      if (role === "following") following.push(id);
      else prior.push(id);
    }
    return { prior, following };
  };
  const isIdListPrefixOf = (a, b) => a.length <= b.length && a.every((x, i) => b[i] === x);
  const isIdListSuffixOf = (a, b) => a.length <= b.length && b.slice(b.length - a.length).join(",") === a.join(",");
  const KEYDIFF_LIMIT = typeof o.keyDiffLimit === "number" ? o.keyDiffLimit : 8;
  const keyDiffTargets = res.triage.filter(
    (r) => r.inCache && (stuckIdSet.has(r.cueId) || r.layer === LAYER_SAVED_NOT_SHOWN)
  );
  res.keyDiffTargeted = keyDiffTargets.length;
  res.keyDiffTruncated = keyDiffTargets.length > KEYDIFF_LIMIT;
  res.keyDiff = keyDiffTargets
    .slice(0, KEYDIFF_LIMIT)
    .map((r) => {
      const disp = cueTrace[r.cueId] ? cueTrace[r.cueId].lastKeyParts : null;
      const stored = partsByCue.get(r.cueId) || [];
      const dispStr = disp ? disp.join("\x1e") : null;
      const dispSide = disp ? "present" : "absent";
      /**
       * 保存側は同一 cueId で複数 variantを持ち得る（ctx / style / 時刻の違い）。
       * 最も差の少ない variant と比べ、完全一致が1つでもあるなら
       * 「キーの形が違う」のではなく「桶の選び間違い」になる。
       */
      let best = null;
      for (const v of stored) {
        const diffs = [];
        const sStr = v.parts.join("\x1e");
        if (disp) {
          const n = Math.max(disp.length, v.parts.length);
          for (let i = 0; i < n; i++) {
            const a = i < disp.length ? disp[i] : null;
            const b = i < v.parts.length ? v.parts[i] : null;
            if (a !== b) diffs.push({ i, disp: a, stored: b });
          }
        }
        const cand = { model: v.model, bucketKey: v.key, parts: v.parts, diffs, exact: dispStr === sStr };
        if (!best || cand.diffs.length < best.diffs.length) best = cand;
      }
      const s0 = best ? best.parts : null;
      const diffs = best ? best.diffs : [];
      /**
       * 閾値判断の根拠: prior 窓の重複率と順序矛盾。
       * 現行の窓ズレ規則（prefix / suffix）では救えない
       * 「1 件落ちて 1 件入る」スライディング窓を実測で確認したため、数値を出す。
       */
      let priorOverlap = null;
      let priorOrderConflict = null;
      try {
        const parseFp = (arr) => {
          const idx = arr ? arr.indexOf("ctxfp") : -1;
          if (idx < 0 || idx + 1 >= arr.length) return null;
          const v = String(arr[idx + 1]);
          const seg = v.split(":");
          if (seg.length < 3 || !/^ctxp\d+$/.test(seg[0])) return null;
          const rows = seg.slice(2).join(":").split("|").filter(Boolean);
          const prior = [];
          const following = [];
          for (const row of rows) {
            const cut = row.lastIndexOf(":");
            const id = cut >= 0 ? row.slice(0, cut) : row;
            const role = cut >= 0 ? row.slice(cut + 1) : "";
            if (role === "following") following.push(id);
            else prior.push(id);
          }
          return { plan: seg[0], target: seg[1], prior, following };
        };
        const pa = parseFp(s0);
        const pb = parseFp(disp);
        if (pa && pb && pa.target === pb.target && pa.plan === pb.plan) {
          const denom = Math.max(pa.prior.length, pb.prior.length);
          const common = pa.prior.filter((x) => pb.prior.includes(x));
          priorOverlap = denom === 0 ? 1 : Math.round((common.length / denom) * 100) / 100;
          const ca = pa.prior.filter((x) => pb.prior.includes(x));
          const cb = pb.prior.filter((x) => pa.prior.includes(x));
          priorOrderConflict = ca.join(",") !== cb.join(",");
        }
      } catch (_e) {
        /* 診断用の数値化。失敗しても判定は止めない */
      }
      const matchesAnyStored = stored.some((v) => dispStr === v.parts.join("\x1e"));
      /**
       * ④ の gate を SW 側で再現する。
       * - followingRelation: equal / stored_prefix（現行規則で OK）/ display_prefix / stored_suffix / none
       * - driftBlockedByFollowing: 現行の単方向条件では通らない（＝**A案で救える候補**）
       * - hasBaseVariant: Fix 4a のベース別名が実在するか（無いなら④自体が引けない＝別原因）
       */
      let followingRelation = null;
      let priorRatio = null;
      let driftBlockedByFollowing = false;
      try {
        const A = fpLists(s0);
        const B = fpLists(disp);
        if (A && B) {
          const denom = Math.max(A.prior.length, B.prior.length);
          const common = A.prior.filter((x) => B.prior.includes(x));
          priorRatio = denom === 0 ? 1 : Math.round((common.length / denom) * 100) / 100;
          const sPref = isIdListPrefixOf(A.following, B.following);
          const dPref = isIdListPrefixOf(B.following, A.following);
          const sSuf = isIdListSuffixOf(A.following, B.following);
          const dSuf = isIdListSuffixOf(B.following, A.following);
          if (A.following.join(",") === B.following.join(",")) followingRelation = "equal";
          else if (sPref && !dPref) followingRelation = "stored_prefix";
          else if (dPref && !sPref) followingRelation = "display_prefix";
          else if (sSuf && !dSuf) followingRelation = "stored_suffix";
          else followingRelation = "none";
          driftBlockedByFollowing = followingRelation !== "equal" && followingRelation !== "stored_prefix";
        }
      } catch (_e) {
        /* 診断用の補助情報。失敗しても判定は止めない */
      }
      const hasBaseVariant = stored.some((v) => Array.isArray(v.parts) && v.parts.indexOf("ctxfp") < 0);
      /**
       * 三点比較（①表示側のキー ②保存 lineKey ③どの桶か）を 1 語の原因に寄せる。
       * ③の桶キーは partsByCue が保持済み（`v.key`）なので、
       * 「訳はあるが別の桶にいた（桶の選び間違い）」と「キー形が違う」を分けられる。
       */
      let cause;
      if (!disp) cause = "disp_absent";
      else if (matchesAnyStored) cause = "key_match";
      else if (!stored.length) cause = "no_stored_variant";
      else if (!diffs.length) cause = "key_match";
      else if (diffs.every((x) => x.i >= 6)) cause = "ctxfp_only";
      else cause = "base_field_diff";
      return {
        cueId: r.cueId,
        layer: r.layer || null,
        /** 表示側にキーがあるか。absent は「比較できなかった」であって「差が無い」ではない */
        dispSide,
        compared: !!disp && stored.length > 0,
        cause,
        displayKey: disp ? disp.join("|") : null,
        storedKey: s0 ? s0.join("|") : null,
        storedModel: best ? best.model : null,
        storedBucketKey: best && best.bucketKey ? best.bucketKey : null,
        /** 三点目の軸：その訳が「今読んでいる桶」に居るのか（居るなら描画側の問題） */
        storedBucketIsLive: !!(activeModelNow && best && best.model === activeModelNow),
        /** ④ の which-gate 判定（A案の要否をここで決める） */
        followingRelation,
        driftBlockedByFollowing,
        hasBaseVariant,
        priorRatio,
        /** 表示側キーと完全一致する保存キーが有るか（有るなら桶選択側の問題） */
        matchesAnyStored,
        storedVariantCount: stored.length,
        priorOverlap,
        priorOrderConflict,
        diffIdx: diffs.slice(0, 4),
        diffCount: diffs.length
      };
    });
  /**
   * ズレが「文脈指紋（idx 6=ctxfp / 7=値）」だけで起きているかを数える。
   * 指紋は track.cues のライブ窓取りなので、前後 cue の増減・統合で動く。
   * 動くと同じ行でも key が別物になり、保存済み訳が永久に引けなくなる。
   */
  res.keyDiffSummary = {
    /** 絞り込みを通過した対象件数（＝比較を試みた総数） */
    targeted: res.keyDiffTargeted,
    /** 実際に比較できた（表示側にキーがあり保存 variant も在る）件数 */
    compared: res.keyDiff.filter((d) => d.compared).length,
    /** 表示側に keyParts が無く比較不能な件数（0 件と混同させないための主役） */
    dispSideAbsent: res.keyDiff.filter((d) => d.dispSide === "absent").length,
    truncated: res.keyDiffTruncated,
    checked: res.keyDiff.length,
    causeCounts: res.keyDiff.reduce((m, d) => ((m[d.cause] = (m[d.cause] || 0) + 1), m), {}),
    /** ④ の which-gate: following の関係別と、A案（双方向化）で救える候補数 */
    followingCounts: res.keyDiff.reduce(
      (m, d) => ((m[d.followingRelation || "null"] = (m[d.followingRelation || "null"] || 0) + 1), m),
      {}
    ),
    driftBlockedByFollowing: res.keyDiff.filter((d) => d.driftBlockedByFollowing).length,
    /** 別名が実は無い（＝④ではなく保存側の問題）件数 */
    missingBaseAlias: res.keyDiff.filter((d) => d.cause === "ctxfp_only" && !d.hasBaseVariant).length,
    exactMatch: res.keyDiff.filter((d) => d.matchesAnyStored).length,
    ctxfpOnly: res.keyDiff.filter(
      (d) => d.diffCount > 0 && d.diffIdx.length > 0 && d.diffIdx.every((x) => x.i >= 6)
    ).length,
    baseFieldDiff: res.keyDiff.filter(
      (d) => d.diffCount > 0 && d.diffIdx.some((x) => x.i < 6)
    ).length,
    /** 窓ズレだが prefix/suffix 関係にない（現行規則では救えない）件数 */
    shiftNotTruncation: res.keyDiff.filter(
      (d) =>
        d.diffCount > 0 &&
        !d.matchesAnyStored &&
        typeof d.priorOverlap === "number" &&
        d.priorOverlap > 0 &&
        d.priorOverlap < 1 &&
        d.priorOrderConflict === false
    ).length,
    priorOverlaps: res.keyDiff.map((d) => d.priorOverlap).filter((x) => typeof x === "number")
  };
  if (res.keyDiffSummary.shiftNotTruncation) {
    res.notes.push(
      "窓がスライドして中身が入り替わった型 " + res.keyDiffSummary.shiftNotTruncation + " 件" +
        "（prior 重複率 " + JSON.stringify(res.keyDiffSummary.priorOverlaps) + "）＝現行の prefix/suffix 規則では救えない"
    );
  }
  if (res.keyDiffSummary.ctxfpOnly) {
    res.notes.push(
      "文脈指紋(ctxfp)のズレだけ " + res.keyDiffSummary.ctxfpOnly +
        " 件＝cue 窓の移動で同じ行が引けない（キー設計上の欠陥。桶・rebind・送信とは無関係）"
    );
  }
  /** ④ のどのゲートで落ちたか（A案の要否を数値で決める） */
  if (res.keyDiffSummary.driftBlockedByFollowing) {
    res.notes.push(
      "④ gate 内訳 " + JSON.stringify(res.keyDiffSummary.followingCounts) +
      " ＝ following が stored_prefix / equal 以外が " + res.keyDiffSummary.driftBlockedByFollowing +
      " 件（現行は stored ⊑ display の単方向のみ。**双方向化＝A案で救える候補**）"
    );
  }
  if (res.keyDiffSummary.missingBaseAlias) {
    res.notes.push(
      "ctxfp ズレなのにベース別名（Fix 4a）が無い群が " + res.keyDiffSummary.missingBaseAlias +
      " 件＝④は発火不能。保存側の別名書き込みが止まっている疑い（content.js 側の話）"
    );
  }
  if (res.keyDiffSummary.baseFieldDiff) {
    res.notes.push("cueId/start/end/speaker 等の基本フィールド差 " + res.keyDiffSummary.baseFieldDiff + " 件");
  }
  /**
   * 盲区の可視化（主目的）: 「0 件」と「比較不能」を出力上で分ける。
   * 従来は keyDiff が空だと notes にも何も出ず、比較が走ったのか不明だった。
   */
  if (res.keyDiffSummary.targeted > 0 && res.keyDiffSummary.compared === 0) {
    res.notes.push(
      "KEYDIFF: 対象 " + res.keyDiffSummary.targeted + " 件、うち**比較 0 件**" +
      "＝表示側にキー（keyParts）が無く比較不能。render を通過していない cue か、" +
      "content.js が古い（ページ再読込が必要）。訳の有無とは無関係"
    );
  } else if (res.keyDiffSummary.dispSideAbsent > 0) {
    res.notes.push(
      "KEYDIFF: 対象 " + res.keyDiffSummary.targeted + " 件のうち " + res.keyDiffSummary.dispSideAbsent +
      " 件は表示側キーが無く比較不能（残り " + res.keyDiffSummary.compared + " 件は比較済み）"
    );
  }
  if (res.keyDiffTruncated) {
    res.notes.push(
      "KEYDIFF: 対象 " + res.keyDiffTargeted + " 件のうち " + res.keyDiff.length +
      " 件だけ比較（keyDiffLimit 既定 8。広げるなら { keyDiffLimit: N }）"
    );
  }

  const mismatched = res.keyDiff.filter((d) => d.displayKey && d.storedKey && d.diffCount > 0);
  const exactFound = res.keyDiff.filter((d) => d.matchesAnyStored);
  if (exactFound.length && exactFound.length === res.keyDiff.length) {
    res.notes.push(
      "表示側キーと完全一致する保存キーが " + exactFound.length + " 件見つかる＝キー構成は正しい。" +
        "それでも miss するなら読んでいる桶（style / ctx / path）が違う。バケット選択側の問題"
    );
  } else if (mismatched.length) {
    res.notes.push(
      "検索キー不一致 " + mismatched.length + " 件（フィールド差 " + mismatched[0].diffCount + " 個/例）" +
        "＝訳は保存済みだが表示側のキーが合わないため hit しない。窓・バッチ・rebind では直らない"
    );
  } else if (res.keyDiff.length && !res.keyDiff.some((d) => d.displayKey)) {
    res.notes.push("render に keyParts が無い＝content.js が古い（ページ再読込が必要）。キー比較はまだできません");
  }

  res.triageSummary = res.triage.reduce((m, r) => ((m[r.layer] = (m[r.layer] || 0) + 1), m), {});
  res.notes.push("inCache 判定はキャッシュ全件の cueId 集合で実施（cueIdSample は表示用のため判定に不使用）。cacheTotalCueIds が総数");

  /**
   * 保存はスリム版、返り値は完全版のままとする（console 出力は落ちていない）。
   * res.captureStorage に全量／実保存バイトを出し、削減効果を実測で見えるようにする。
   */
  try {
    const useFull = o.storeFullCapture === true;
    const built = useFull ? { payload: res, cuts: { arrays: [], str: 0, depth: 0 } } : buildSlimCapturePayload(res);
    const fullBytes = measureTextUnits(stringifySafe(res)).utf8;
    const slimBytes = measureTextUnits(stringifySafe(built.payload)).utf8;
    const savedBytes = useFull ? fullBytes : slimBytes;
    res.captureStorage = {
      mode: useFull ? "full" : "slim",
      fullBytes,
      slimBytes,
      savedBytes,
      savedKib: Math.round(savedBytes / 1024),
      fullKib: Math.round(fullBytes / 1024),
      arrayCuts: built.cuts.arrays.length,
      longStrings: built.cuts.str,
      deepCuts: built.cuts.depth
    };
    await chrome.storage.local.set({ sp_diag_capture_v1: { at: res.capturedAt, payload: built.payload } });
    res.notes.push(
      "sp_diag_capture_v1 にも保存済み（" + res.captureStorage.mode + " " + res.captureStorage.savedKib +
      " KiB / 全量なら " + res.captureStorage.fullKib + " KiB" +
      (useFull ? "" : "、配列 " + res.captureStorage.arrayCuts + " 件を切り詰め") + "）"
    );
  } catch (e) {
    res.notes.push("capture 保存失敗: " + e.message);
  }
  /**
   * 貼り付け用の要約。ダンプ全体を貼らずとも、この 1 行で律速が確定できる形にする。
   */
  res.headline =
    "span=" + (res.throughput ? res.throughput.logSpanSec : 0) + "s" +
    " sends/min=" + (res.throughput ? res.throughput.sendsPerMin : "-") +
    " activeSends/min=" + (res.throughput ? res.throughput.sendsPerActiveMin : "-") +
    " accepted/min=" + (res.throughput ? res.throughput.acceptedCuesPerMin : "-") +
    " acceptedActive/min=" + (res.throughput ? res.throughput.acceptedCuesPerActiveMin : "-") +
    " lagP50=" + (res.delay && res.delay.lagMs ? res.delay.lagMs.p50 + "ms" : "-") +
    " stuck=" + (res.delay ? res.delay.stuckCount : 0) +
    " triage=" + JSON.stringify(res.triageSummary) +
    " halted=" + (res.runtime ? res.runtime.halted : "?") +
    " models=" + JSON.stringify((res.runtime && res.runtime.liteInListCache) || []);

  /**
   * 1 回の paste で全部出るようにする要約テキスト。
   * （`a() → b` のような矢印記法は JS ではない為、コンソールでは SyntaxError になる。
   *   従来この記法で案内して失敗を生んだので、自動出力にまとめる。）
   */
  res.reportText = [
    "HEADLINE  " + res.headline,
    "NOTES     " + (res.notes.length ? res.notes.join(" | ") : "(なし)"),
    "DIAG      " + JSON.stringify(res.diagFreshness),
    "DELAY     " + JSON.stringify({
      metric: res.delay ? res.delay.metric : null,
      lagMs: res.delay ? res.delay.lagMs : null,
      stuck: res.delay ? res.delay.stuckCount : 0,
      stuckSample: res.delay ? res.delay.stuckCues.slice(0, 5) : []
    }),
    "SENDS     " + JSON.stringify({
      rpcMs: res.throughput ? res.throughput.latencyMs : null,
      last: res.throughput ? res.throughput.lastSends : []
    }),
    "RUNTIME   " + JSON.stringify({
      active: res.runtime ? res.runtime.activeModelId : null,
      halted: res.runtime ? res.runtime.halted : null,
      pauseRemainMs: res.runtime ? res.runtime.sendPauseRemainMs : null,
      excluded: res.runtime ? res.runtime.excluded : [],
      excludedStale: res.runtime ? res.runtime.excludedStale : [],
      recoveryEtaMin: res.runtime ? res.runtime.recoveryEtaMin : 0,
      unavailable: res.runtime ? res.runtime.unavailableModels : [],
      modelFallbackEvents: res.modelFallbackAccept ? res.modelFallbackAccept.events : 0,
      modelFallbackPairs: res.modelFallbackAccept ? res.modelFallbackAccept.pairs : [],
      cacheTotalCueIds: res.cacheTotalCueIds
    }),
    "BUCKETS   " + JSON.stringify({
      buckets: res.cacheBuckets,
      bucketCount: res.cacheBuckets.length,
      multiBucketCues: res.cueIdInMultiBuckets,
      multiBucketByPath: res.cueIdInMultiBucketsByPath,
      naiveCueIdDupe: res.cueIdInMultiBucketsNaive,
      crossEpisodeCollisions: res.crossEpisodeCueIdCollisions,
      dupeOnlyByDims: res.dupeOnlyByDims,
      dupeAcrossRevisions: res.dupeAcrossRevisions,
      dupeAcrossStyles: res.dupeAcrossStyles,
      dupeAcrossEngines: res.dupeAcrossEngines,
      dupeAcrossCtx: res.dupeAcrossCtx,
      multiKeyCues: res.cueIdMultiKeySameBucket,
      maxKeysPerCue: res.maxKeysPerCue,
      multiKeyDiffProfile: res.multiKeyDiffProfile,
      gcDroppableKeys: res.multiKeyGcDroppableKeys,
      multiKeySamples: (res.multiKeySamples || []).slice(0, 3),
      modelMismatchBuckets: (res.modelMismatchBuckets || []).length,
      modelMismatchSamples: (res.modelMismatchBuckets || []).slice(0, 3),
      cacheTotalBytes: res.cacheTotalBytes,
      episodes: (res.cacheEpisodes || []).slice(0, 6),
      orphans: res.bucketOrphans.slice(0, 5),
      orphanCount: res.bucketOrphans.length,
      active: activeModelNow,
      live: res.liveBucket
    }),
    "STORAGE   " + JSON.stringify({
      bytesInUse: res.storageBytesInUse == null ? null : res.storageBytesInUse,
      quotaBytes: res.storageQuotaBytes,
      usedPct: res.storageBytesInUse ? Math.round((res.storageBytesInUse / res.storageQuotaBytes) * 1000) / 10 : null,
      cacheUtf8: res.storageFootprint ? res.storageFootprint.cacheUtf8 : null,
      cacheChars: res.storageFootprint ? res.storageFootprint.cacheChars : null,
      diagUtf8: res.storageFootprint
        ? res.storageFootprint.diagLogsUtf8 + res.storageFootprint.diagCaptureUtf8 : null,
      diagEntries: res.storageFootprint ? res.storageFootprint.diagLogsEntries : null,
      cacheSharePct: res.storageFootprint ? res.storageFootprint.cacheSharePct : null,
      diagSharePct: res.storageFootprint ? res.storageFootprint.diagSharePct : null,
      residualUtf8: res.storageFootprint ? res.storageFootprint.residualUtf8 : null
    }),
    "LOAD      " + JSON.stringify(res.cacheLoads),
    "REBIND    " + JSON.stringify((res.cacheRebind || []).slice(-4).map((e) => ({
      reason: e.reason,
      prev: e.prevModel,
      next: e.nextModel,
      cueMapSizeBefore: e.cueMapSizeBefore,
      evacuatedToHold: e.evacuatedToHold,
      holdSizeBefore: e.holdSizeBefore,
      holdSizeAfterEvac: e.holdSizeAfterEvac,
      holdCleared: e.holdCleared
    }))),
    "KEYDIFF   " + JSON.stringify({ summary: res.keyDiffSummary, sample: res.keyDiff.slice(0, 2) }),
    "TRIAGE    " + JSON.stringify(res.triage.slice(0, 10))
  ].join("\n");

  try {
    self.__spgtCapture = res;
    console.table(res.triage.length ? res.triage : [{ note: "欠落 cue 未特定" }]);
    console.log(res.reportText);
    console.log("SPGT: 全文が要れば copy(self.__spgtCapture.reportText)");
  } catch (_e) {
    // Node テスト環境用（console / self が無い場合でも戻り値は有効）
  }
  return res;
}

function bgActivateGeminiModel(modelId, reason) {
  if (!spModelSel || !modelId) return;
  const prev = geminiRuntime.activeModelId;
  const prevReason = geminiRuntime.lastSwitchReason;
  spModelSel.activateModel(geminiRuntime, modelId, reason);
  if (prev !== modelId) {
    void logModelSwitchDiag(prev, modelId, reason);
  }
  if (prev !== modelId || prevReason !== geminiRuntime.lastSwitchReason) {
    traceRuntimeReasonUpdate("activate_model", {
      prevModelId: prev || null,
      nextModelId: modelId,
      reason: reason || null,
      prevSwitchReason: prevReason || null
    });
  }
}

function getSpGeminiSelector() {
  if (typeof SpGeminiModelSelector !== "undefined") return SpGeminiModelSelector;
  try {
    return require("./gemini_model_selector.js");
  } catch (_e) {
    return null;
  }
}

const spModelSel = getSpGeminiSelector();

function getSpSendPace() {
  if (typeof SpGeminiSendPace !== "undefined") return SpGeminiSendPace;
  try {
    return require("./gemini_send_pace.js");
  } catch (_e) {
    return null;
  }
}

const spSendPace = getSpSendPace();

/**
 * 全タブ共通の Gemini 送信間隔 state（background の実HTTP送信直前に使う）。
 * content 側のタブ別制限とは別に、background 内のチャンク分割・再試行・
 * モデル切替・複数タブからの同時要求をまとめて制限する。
 */
const geminiSendIntervalState = { lastSendAt: 0, sendTimestamps: [] };

/** 503 等 server_error の一時除外時間（ms）。過負荷は短時間で回復し得るため 60〜120 秒に収める */
const SERVER_ERROR_EXCLUDE_MS = 90 * 1000;
/**
 * cooling 待機の上限（ms）。除外の最早解除時刻が5分以上先でも旧 300000 で起きていたため、
 * daily_quota の 15分フォールバック（:2105）では解除前に再送＝空振りになっていた。
 * 待避・復帰予約は既存の pause 経路（content.js PACING_AWAIT_MAX_MS / scheduleGeminiPaceResume）が担う。
 */
const EXCLUDE_WAIT_MAX_MS = 20 * 60 * 1000;

async function waitForGeminiSendPause(job) {
  if (!spSendPace) return;
  let remain = spSendPace.pauseRemainingMs(geminiRuntime);
  while (remain > 0) {
    job?.assertActive?.();
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remain)));
    remain = spSendPace.pauseRemainingMs(geminiRuntime);
  }
}

let geminiRuntime = spModelSel ? spModelSel.createGeminiModelRuntime() : { activeModelId: null, excludedUntil: new Map() };
let geminiModelOpsChain = Promise.resolve();
let geminiListExploreInFlight = null;

function getGeminiStandardModelId() {
  if (spModelSel) {
    const id = spModelSel.getActiveModelId(geminiRuntime);
    if (id) return id;
    return null;
  }
  if (typeof SpGeminiStandardModel !== "undefined" && SpGeminiStandardModel.getDefaultCandidateId) {
    return SpGeminiStandardModel.getDefaultCandidateId();
  }
  return "gemini-3.5-flash-lite";
}

function resolveBatchModelName(request) {
  const engine = request && request.engine ? request.engine : "";
  if (engine === "gemini") {
    const snap = request && request.modelName ? String(request.modelName) : "";
    return snap || getGeminiStandardModelId();
  }
  return (request && request.modelName) || "";
}

/**
 * 一時除外中の候補を列挙する（読み取り専用・解除操作はしない）。
 * selector 側に summarizeActiveTransientExclusions が無いため、従来この戻り値は常に空だった。
 * cooling の理由切り分けに使う（rate_limit_short≈60秒 / server_error=90秒 / 不明な除外は最長15分）。
 */
function summarizeTransientExclusionsForDiag() {
  const out = [];
  if (!spModelSel || !geminiRuntime || !geminiRuntime.excludedUntil) return out;
  const now = Date.now();
  const eligible = spModelSel.getEligibleIdsFromRuntime(geminiRuntime);
  for (const id of eligible) {
    if (spModelSel.isModelPermanentlyUnavailable(geminiRuntime, id)) continue;
    const until = geminiRuntime.excludedUntil.get(id);
    if (typeof until !== "number" || until <= now) continue;
    out.push({
      modelId: id,
      untilIso: new Date(until).toISOString(),
      remainMs: until - now,
      switchReason: geminiRuntime.lastSwitchReason || null
    });
  }
  return out;
}

function getGeminiModelStatusSnapshot() {
  const active = getGeminiStandardModelId();
  const transientBlocks =
    spModelSel && typeof spModelSel.summarizeActiveTransientExclusions === "function"
      ? spModelSel.summarizeActiveTransientExclusions(geminiRuntime, Date.now())
      : summarizeTransientExclusionsForDiag();
  return {
    activeModelId: active,
    lastSwitchReason: geminiRuntime.lastSwitchReason || null,
    lastSwitchAt: geminiRuntime.lastSwitchAt || null,
    geminiHalt: geminiRuntime.geminiHalt || null,
    sendPauseUntil: geminiRuntime.sendPauseUntil || 0,
    unavailableModels: geminiRuntime.unavailableModels || {},
    transientExclusions: transientBlocks,
    eligibleIds: spModelSel ? spModelSel.getEligibleIdsFromRuntime(geminiRuntime) : [],
    candidates: spModelSel ? spModelSel.candidateIdsInOrder() : [],
    verified: spModelSel ? spModelSel.VERIFIED_GEMINI_CANDIDATES : [],
    liteUserPriorityOrder: geminiRuntime.liteUserPriorityOrder || null,
    liteUserQualitySkipIds: geminiRuntime.liteUserQualitySkipIds || null
  };
}

/**
 * halt detail をそのままユーザーに出さないための日本語文言表。
 * 旧実装は detail 指定時も「許可リストと一覧の共通候補がありません（停止します）」に
 * 化けていたが、実際は全候補の一時除外で自動再開するケースが大半だった（実測 2026-11-28）。
 */
const NO_ELIGIBLE_MODEL_MESSAGES = {
  all_candidates_blocked:
    "利用可能な Lite モデルが全て一時除外中のため待機します（冷却解除後に自動で再開します）。",
  all_allowlisted_blocked:
    "許可リスト内の Lite モデルが全て一時除外中のため待機します（冷却解除後に自動で再開します）。",
  allowlist_empty_intersection:
    "許可リストと一覧に共通の Lite モデルがありません。モデル設定を確認してください（原文表示）。",
  eligible_empty:
    "一覧から利用可能な Lite モデルが見つかりません。少し待ってから自動で再評価します（原文表示）。"
};

function makeNoEligibleGeminiError(detail) {
  const key = typeof detail === "string" && detail ? detail : "";
  const known = NO_ELIGIBLE_MODEL_MESSAGES[key] || null;
  const err = new Error(
    known || key || "許可リストと一覧の共通候補がありません。字幕翻訳を停止します（原文表示）。"
  );
  err.geminiErrorKind = "no_eligible_model";
  err.haltDetail = key || null;
  err.isRetryable = false;
  err.failureStage = "model_gate";
  return err;
}

/** 全候補が一時除外（excludedUntil）のみのときの例外。halt は掛けない。 */
function makeModelsCoolingError(retryAfterMs) {
  const sec = Math.max(1, Math.round(retryAfterMs / 1000));
  const err = new Error(`利用可能なモデルが一時除外中です（約${sec}秒後に再試行）`);
  err.geminiErrorKind = "models_cooling";
  err.isRetryable = false;
  err.retryAfterMs = retryAfterMs;
  err.failureStage = "model_gate";
  return err;
}

/**
 * 全候補が「一時除外のみ（永久扱いなし）」か判定する。
 *
 * @returns {{ cooling: boolean, retryAfterMs: number|null }}
 *
 * 2026-11-28 改訂: 旧実装は永久除外（unavailableModels）が 1 件あるだけで cooling=false に
 * したため、503 で全 Lite が一時除外中であっても、一部が過去に永久マークされているだけで
 * 「停止します（原文表示）」になり、解除予定まで待つことが出来なかった。
 * 今は「今すぐ使える候補が無い」＋「将来の解除予定が 1 つ以上ある」なら cooling=true とする。
 */
function evaluateModelsCooling(nowMs) {
  if (!spModelSel) return { cooling: false, retryAfterMs: null };
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  const eligible = spModelSel.getEligibleIdsFromRuntime(geminiRuntime);
  if (!eligible.length) return { cooling: false, retryAfterMs: null };
  let earliest = null;
  let usableNow = false;
  for (const id of eligible) {
    if (spModelSel.isModelPermanentlyUnavailable(geminiRuntime, id)) {
      // 永久除外の候補は待っても戻らないので数えない（他を継続）
      continue;
    }
    if (!spModelSel.isModelExcluded(geminiRuntime, id, now)) {
      // 除外されていない候補があるなら cooling ではない
      usableNow = true;
      break;
    }
    const until = geminiRuntime.excludedUntil.get(id);
    if (typeof until === "number" && (earliest == null || until < earliest)) {
      earliest = until;
    }
  }
  if (usableNow) return { cooling: false, retryAfterMs: null };
  if (earliest == null) return { cooling: false, retryAfterMs: null };
  const raw = earliest - now;
  const clamped = Math.min(EXCLUDE_WAIT_MAX_MS, Math.max(5000, raw));
  return { cooling: true, retryAfterMs: clamped };
}

/**
 * 同一 RPC 内で全利用可能 Lite が一時除外のみになったとき、server_error の代わりに models_cooling を返す。
 */
function shouldThrowModelsCoolingAfterAdaptiveExhaustion(lastError, sharedQuotaSeen) {
  if (sharedQuotaSeen || !lastError || !spModelSel) return false;
  if (lastError.failureStage === "gemini_keyed_parse" || lastError.parseReason) return false;
  if (
    lastError.failureStage === "gemini_content_blocked" ||
    lastError.geminiErrorKind === "content_blocked"
  ) {
    return false;
  }
  if (lastError.stopAllCandidates) return false;
  const kind = lastError.geminiErrorKind;
  if (kind !== "server_error" && kind !== "rate_limit_short") return false;
  const now = Date.now();
  const eligible = spModelSel.getEligibleIdsFromRuntime(geminiRuntime);
  if (!eligible.length) return false;
  for (const id of eligible) {
    if (spModelSel.isModelPermanentlyUnavailable(geminiRuntime, id)) return false;
    if (!spModelSel.isModelExcluded(geminiRuntime, id, now)) return false;
  }
  const cooling = evaluateModelsCooling(now);
  return cooling.cooling === true;
}

async function reconcileGeminiRuntimeForApiKey(apiKey) {
  if (!spModelSel || !apiKey) return;
  const fp = spModelSel.fingerprintApiKey(apiKey);
  if (
    fp &&
    geminiRuntime.apiKeyFingerprint &&
    geminiRuntime.apiKeyFingerprint !== fp
  ) {
    spModelSel.resetRuntimeForNewApiCredential(geminiRuntime);
  }
  if (fp) geminiRuntime.apiKeyFingerprint = fp;
  await persistGeminiRuntime();
}

async function prepareGeminiTranslationGate(apiKey, snapshotModel) {
  if (!spModelSel) return { ok: true, modelId: getGeminiStandardModelId() };
  await syncLiteUserPrefsFromStorage();
  await reconcileGeminiRuntimeForApiKey(apiKey);
  spModelSel.sanitizeRuntimeModels(geminiRuntime);
  if (
    spModelSel.isGeminiHalted(geminiRuntime) &&
    (spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) ||
      spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime))
  ) {
    // 既存の一覧キャッシュで再評価を先に試す（一覧APIの強制再取得は最小限に）
    const hasCachedList =
      geminiRuntime.listCache &&
      Array.isArray(geminiRuntime.listCache.availableIds) &&
      geminiRuntime.listCache.availableIds.length > 0;
    if (hasCachedList) {
      spModelSel.reevaluateHaltAndPick(
        geminiRuntime,
        geminiRuntime.listCache.availableIds,
        Date.now()
      );
      await persistGeminiRuntime();
    }
    if (spModelSel.isGeminiHalted(geminiRuntime)) {
      // キャッシュで解除できなければ一覧を再取得（強制）
      await ensureGeminiActiveFromList(apiKey, { forceListRefetch: true });
    }
  } else if (
    spModelSel.isGeminiHalted(geminiRuntime) &&
    !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) &&
    !spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime)
  ) {
    throw makeNoEligibleGeminiError(
      geminiRuntime.geminiHalt && geminiRuntime.geminiHalt.detail
        ? String(geminiRuntime.geminiHalt.detail)
        : null
    );
  }
  await ensureGeminiActiveFromList(apiKey);
  const modelId = spModelSel.getActiveModelId(geminiRuntime);
  if (!modelId) {
    // 全候補が一時除外のみ（永久扱いなし）なら halt を掛けず models_cooling を返す
    const cooling = evaluateModelsCooling(Date.now());
    if (cooling.cooling) {
      // ensureGeminiActiveFromList 内の再評価で halt が立っている場合があるため解除する
      if (spModelSel.isGeminiHalted(geminiRuntime)) {
        spModelSel.clearGeminiHalt(geminiRuntime);
        await persistGeminiRuntime();
      }
      throw makeModelsCoolingError(cooling.retryAfterMs);
    }
    spModelSel.setGeminiHalt(geminiRuntime, "no_eligible_model", "eligible_empty");
    await persistGeminiRuntime();
    throw makeNoEligibleGeminiError("eligible_empty");
  }
  if (snapshotModel && !spModelSel.isLiteCandidateId(snapshotModel)) {
    // スナップショットが非 Lite（旧版的な既定値残存）のときだけ整形する。
    // 静的 allowlist 基準だと、一覧由来の新 Lite を含む正常系で毎回 sanitize される。
    spModelSel.sanitizeRuntimeModels(geminiRuntime);
  }
  return { ok: true, modelId };
}

async function withGeminiModelOps(fn) {
  const run = geminiModelOpsChain.then(() => fn());
  geminiModelOpsChain = run.catch(() => {});
  return run;
}

async function persistGeminiRuntime() {
  if (!spModelSel || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  const payload = spModelSel.serializeRuntime(geminiRuntime);
  payload.updatedAt = Date.now();
  try {
    await chrome.storage.local.set({ [spModelSel.STORAGE_KEY]: payload });
  } catch (_e) {
    // ignore persistence errors
  }
}

async function hydrateGeminiRuntimeFromStorage() {
  if (!spModelSel || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    const data = await chrome.storage.local.get(spModelSel.STORAGE_KEY);
    const row = data && data[spModelSel.STORAGE_KEY];
    if (row && typeof row === "object") {
      geminiRuntime = spModelSel.createGeminiModelRuntime(row);
      spModelSel.sanitizeRuntimeModels(geminiRuntime);
    }
    await syncLiteUserPrefsFromStorage();
  } catch (_e) {
    // keep in-memory defaults
  }
}

async function syncLiteUserPrefsFromStorage() {
  if (!spModelSel || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    const key = spModelSel.LITE_USER_PREFS_STORAGE_KEY;
    const data = await chrome.storage.local.get(key);
    spModelSel.applyLiteUserPrefs(geminiRuntime, data && data[key]);
  } catch (_e) {
    // ignore
  }
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onInstalled) {
  hydrateGeminiRuntimeFromStorage();
}

// 同一リクエストの実行中重複抑止（In-flight Request Deduplication）
const inFlightRequests = new Map(); // key -> Promise
const MAX_IN_FLIGHT_CACHE = 100;

function getBatchDedupeKey(request) {
  const texts = request.texts || [];
  const model = resolveBatchModelName(request);
  const engine = request.engine || "";
  const style = request.style || "";
  const revision = request.translationRevision != null
    ? String(request.translationRevision)
    : (typeof SpTranslationCache !== "undefined" ? String(SpTranslationCache.TRANSLATION_REVISION) : "");
  let metaPart = "";
  if (Array.isArray(request.lineMeta)) {
    metaPart = request.lineMeta
      .map((row) => {
        if (!row || typeof row !== "object") return "";
        const id = row.id || "";
        const rid = row.requestId || "";
        const sp = row.speaker || "";
        const ms = row.multiSpeaker ? "1" : "0";
        return `${id}\u0003${rid}\u0003${sp}\u0003${ms}`;
      })
      .join("\u0002");
  }
  let ctxPart = ":ctx:off";
  if (request.contextTranslationEnabled === true) {
    const plan = typeof SpContextTranslationPlan !== "undefined" ? SpContextTranslationPlan : null;
    const fps = Array.isArray(request.contextFingerprints) ? request.contextFingerprints : [];
    ctxPart = plan && plan.buildContextAwareDedupeSuffix
      ? plan.buildContextAwareDedupeSuffix(fps)
      : `:ctx:${fps.join("\u0004")}`;
  }
  return `r${revision}:${engine}:${model}:${style}:${metaPart}:${texts.join("\u0001")}${ctxPart}`;
}

const SIMPLE_TRANSLATION_DIRECTIVE = `自然で簡潔な日本語字幕に翻訳してください。
原文の意味、冗談、罵倒、怒りの強さを保ってください。
原文や文脈にない呼びかけ・主語・罵倒・台詞を足さない。比喩や場面説明を原文にない情報で膨らませない。
不必要な一人称や、原文から判断できない強い人物口調を付け足さないでください。
キャラクター別口調・一人称の付け替えは行わないでください。
呼びかけの人名（Stan 等）は相手への名前であり、話者自身の一人称ではない。原文にない人物名を訳文に追加しない。
改行は折り返しの可能性がある。改行・句点の数だけで複数話者とみなさない。同一cueで行頭に話者区切り（- 等）が付いた複数行、または話者タグが複数ある場合は訳文もその区切りと順序を保ち、各行を改行で区切る。勝手に結合・分割しない。行頭ハイフンから話者や性別を推測しない。`;

const MULTI_UTTERANCE_TRANSLATION_RULE = `改行は折り返しの可能性がある。改行・句点の数だけで複数話者とみなさない。同一cueで行頭に話者区切り（- 等）が付いた複数行、または話者タグが複数ある場合は訳文もその区切りと順序を保ち、各行を改行で区切る。勝手に結合・分割しない。行頭ハイフンから話者や性別を推測しない。`;

const SLANG_TRANSLATION_NOTE = `【スラング（単語固定訳にしない。発話全体の意味・役割を優先）】
dude：カタカナ誤音写（「ダード」等）は使わない。呼びかけ・感嘆・普通名詞を区別し、前後の文脈と口調に合わせて自然な日本語に意訳する（「デュード」「相棒」「お前」「なあ」「よう」「やつ」等へ一律固定しない。意図的に「デュード」を残すことも可）。dude から話者・相手の人物を推定しない。
スラングは皮肉・驚き・親しみ・罵倒の機能を保つ。原文にない罵倒や攻撃性を足さない。強い表現を一律に無害化もしない。`;

const VOCAL_STAGE_TRANSLATION_NOTE = `【発声・場面説明（角括弧・mumbles 等）】
[Kenny mumbles]、[gasps]、muffled speech 等は発声・演出説明であり、単独の台詞ではない。
角括弧「名前+動作」（Kenny mumbles 等）は話者確定に使わない。口調プロファイルを当てない。
訳文では簡潔な日本語の発声説明にしてよい（例：(もごもご…)、(息を飲む)）。原文にない台詞を足さない。
行頭ハイフンで区切られた複数行では各行を保ち、発声行と台詞行を結合しない。`;

const CONTEXT_REFERENCE_TRANSLATION_NOTE = `【参照文脈の使い方（参照ブロックありのとき）】
参照行は出力に含めない。参照行の話者・口調・一人称を対象行へ持ち込まない。
参照や前後の名前から、対象行の話者を確定しない。参照の呼びかけ名を対象行の一人称根拠にしない。
辞書にない固有名を訳文に足さない。対象原文にない呼びかけ・主語・罵倒・台詞を足さない。
話者不明・複数話者の行では、参照から人物口調を補わない（kotera の D と同旨）。`;

function formatSimpleLineIdBlock(texts, lineMeta) {
  const list = Array.isArray(texts) ? texts : [];
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  // requestId 付きオブジェクト配列を要求する（旧 string[] を誘発しない）。
  // requestId が無い行は cueId で代替し、それも無ければ行番号を ID として明示する。
  const rows = list.map((text, index) => {
    const m = meta[index] || {};
    const rid = m.requestId || m.id || `line-${index}`;
    return `${index}\trequestId=${rid}`;
  });
  return `【翻訳行 requestId（出力は [{"requestId":"...","text":"..."}] の配列。文字列だけの配列は不可。requestId は入力どおり返す）】
${rows.join("\n")}
`;
}

function isGeminiContentBlockedError(err) {
  return !!(
    err &&
    (err.failureStage === "gemini_content_blocked" ||
      err.geminiErrorKind === "content_blocked")
  );
}

function classifyError(err) {
  const msg = err?.message || String(err || "");
  let status = err?.status || err?.httpStatus || 500;
  if (isGeminiContentBlockedError(err) && err.httpSucceeded === true) {
    status = typeof err.httpStatus === "number" ? err.httpStatus : 200;
  }

  const statusMatch = msg.match(/\((\d{3})\)/) || msg.match(/HTTP\s*(\d{3})/i) || msg.match(/"code":\s*(\d{3})/);
  if (statusMatch) {
    status = parseInt(statusMatch[1], 10);
  }

  // 4xx系（429以外: 400, 401, 403, 404等）や認証エラーは再試行不可
  const lowerMsg = msg.toLowerCase();
  const is4xxClientError = status >= 400 && status < 500 && status !== 429;
  const isFatalMessage = lowerMsg.includes("api_key_invalid") ||
                         lowerMsg.includes("invalid api key") ||
                         lowerMsg.includes("api key invalid") ||
                         lowerMsg.includes("authentication failure") ||
                         msg.includes("認証に失敗しました") ||
                         msg.includes("APIキーが無効です") ||
                         msg.includes("設定されていません");

  let isRetryable = !is4xxClientError && !isFatalMessage;
  if (err?.failureStage === "gemini_keyed_parse" || err?.parseReason) {
    isRetryable = false;
  } else if (
    msg.includes("翻訳件数不一致") ||
    msg.includes("翻訳データの解析に失敗") ||
    msg.includes("件目が空または無効")
  ) {
    isRetryable = true;
  }
  if (err?.isRetryable === true) isRetryable = true;
  if (err?.isRetryable === false) isRetryable = false;

  let geminiErrorKind = err?.geminiErrorKind || null;
  // P1 差異2 修正: 分類結果を外に出す（従来は if ブロック内で捨てられ、
  // RetryInfo / Retry-After から復元した待機長が返り値に届かなかった）
  let httpCls = null;
  if (!geminiErrorKind && spModelSel) {
    httpCls = spModelSel.enrichClassificationWithRetry(
      spModelSel.classifyGeminiHttpError(status, msg),
      msg,
      null
    );
    geminiErrorKind = httpCls.kind;
    if (httpCls.kind === "daily_quota" || httpCls.kind === "shared_quota" || httpCls.stopAllCandidates) {
      isRetryable = false;
    }
  }
  if (
    geminiErrorKind === "daily_quota" ||
    geminiErrorKind === "free_tier_limit_zero" ||
    geminiErrorKind === "shared_quota" ||
    geminiErrorKind === "no_eligible_model" ||
    geminiErrorKind === "content_blocked" ||
    err?.stopAllCandidates
  ) {
    isRetryable = false;
  }

  const deeplErrorKind = err?.deeplErrorKind || null;
  if (
    deeplErrorKind === "deepl_auth" ||
    deeplErrorKind === "deepl_quota" ||
    deeplErrorKind === "deepl_client" ||
    deeplErrorKind === "deepl_bad_request"
  ) {
    isRetryable = false;
  }

  return {
    status,
    isRetryable,
    message: msg,
    geminiErrorKind,
    deeplErrorKind,
    // P1 差異2: err 側の明示値を優先し、無ければ selector が復元した待機長を使う
    retryAfterMs: err?.retryAfterMs ?? (httpCls && typeof httpCls.retryAfterMs === "number" ? httpCls.retryAfterMs : null),
    quotaRetryAt: err?.quotaRetryAt ?? (httpCls && typeof httpCls.quotaRetryAt === "number" ? httpCls.quotaRetryAt : null)
  };
}

function buildBatchErrorResponse(err) {
  const classified = classifyError(err);
  return {
    success: false,
    error: classified.message,
    message: classified.message,
    status: classified.status,
    isRetryable: classified.isRetryable,
    geminiErrorKind: classified.geminiErrorKind || err?.geminiErrorKind || null,
    deeplErrorKind: classified.deeplErrorKind || err?.deeplErrorKind || null,
    retryAfterMs: err?.retryAfterMs ?? classified.retryAfterMs ?? null,
    quotaRetryAt: err?.quotaRetryAt ?? classified.quotaRetryAt ?? null,
    geminiSendPauseUntil: typeof geminiRuntime.sendPauseUntil === "number"
      ? geminiRuntime.sendPauseUntil
      : (err?.geminiSendPauseUntil ?? null),
    failureStage: err?.failureStage || "translate_batch",
    activeModelId: err?.usedModel || getGeminiStandardModelId(),
    modelSwitchReason: geminiRuntime.lastSwitchReason || null,
    requestedModel: err?.requestedModel || null,
    attemptedModelId: err?.attemptedModelId || null,
    httpSucceeded: err?.httpSucceeded === true,
    responseKind: err?.responseKind || null,
    parseReason: err?.parseReason || null,
    rowIssue: err?.rowIssue || null,
    finishReason: err?.finishReason || null,
    promptBlockReason: err?.promptBlockReason || null,
    blockedRequestIds: Array.isArray(err?.blockedRequestIds) ? err.blockedRequestIds : null,
    geminiModelsAttempted: Array.isArray(err?.geminiModelsAttempted) ? err.geminiModelsAttempted : null,
    geminiHttpSendCount: typeof err?.geminiHttpSendCount === "number" ? err.geminiHttpSendCount : null
  };
}

chrome.runtime.onInstalled.addListener(() => {
  console.log("[SouthPark-AI] Extension installed / updated to v2.2.4.");
});

// メッセージディスパッチャー
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "TEST_API_KEY") {
    handleTestApiKey(request)
      .then(res => sendResponse({ success: true, ...res }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === "FETCH_GEMINI_MODELS") {
    fetchAvailableGeminiModels(request.apiKey)
      .then(models => sendResponse({ success: true, models }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === "GET_GEMINI_MODEL_STATUS") {
    sendResponse({ success: true, ...getGeminiModelStatusSnapshot() });
    return false;
  }

  if (request.type === "GET_CACHE_SUMMARY") {
    (async () => {
      try {
        const all = await chrome.storage.local.get(null) || {};
        const cacheKeys = Object.keys(all).filter((k) => k.startsWith("sp_cache_r"));
        let saveFailures = [];
        const diag = all.sp_diag_logs_v1;
        if (diag && Array.isArray(diag.logs)) {
          saveFailures = diag.logs.filter((e) => e && e.emitStage === "cache-save-fail").slice(-5);
        }
        let storageBytesInUse = null;
        try {
          if (chrome.storage.local.getBytesInUse) {
            storageBytesInUse = await chrome.storage.local.getBytesInUse(null);
          }
        } catch (_e) {}
        sendResponse({
          success: true,
          bucketCount: cacheKeys.length,
          saveFailures: saveFailures,
          storageBytesInUse: storageBytesInUse,
          storageQuotaBytes: STORAGE_LOCAL_QUOTA_BYTES
        });
      } catch (e) {
        sendResponse({ success: false, error: e.message });
      }
    })();
    return true;
  }

  if (request.type === "TRANSLATE_BATCH") {
    if (
      request.engine === "gemini" &&
      spModelSel &&
      spModelSel.isGeminiHalted(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime)
    ) {
      sendResponse(buildBatchErrorResponse(makeNoEligibleGeminiError()));
      return false;
    }
    const dedupeKey = getBatchDedupeKey(request);

    // 同一リクエストが既に実行中ならそのPromiseを共有
    if (inFlightRequests.has(dedupeKey)) {
      inFlightRequests.get(dedupeKey)
        .then(res => sendResponse({ success: true, ...res }))
        .catch(err => {
          sendResponse(buildBatchErrorResponse(err));
        });
      return true;
    }

    // 新規実行
    const executionPromise = handleTranslateBatch(request);

    // Mapが過大にならないよう最大上限で古いものを整理
    if (inFlightRequests.size > MAX_IN_FLIGHT_CACHE) {
      const firstKey = inFlightRequests.keys().next().value;
      inFlightRequests.delete(firstKey);
    }
    inFlightRequests.set(dedupeKey, executionPromise);

    executionPromise
      .then(res => sendResponse({ success: true, ...res }))
      .catch(err => {
        console.error("[SouthPark-AI] Translate Batch Fatal Error:", err);
        sendResponse(buildBatchErrorResponse(err));
      })
      .finally(() => {
        inFlightRequests.delete(dedupeKey);
      });
    return true;
  }
});

/**
 * Gemini モデル一覧 API（探索用。generateContent は送らない）
 */
async function fetchGeminiModelsListRaw(apiKey) {
  if (!apiKey) {
    console.warn("[SouthPark-AI][model-list-diag]", {
      stage: "no_api_key",
      reason: "Gemini APIキーが入力されていません。"
    });
    throw new Error("Gemini APIキーが入力されていません。");
  }
  const versions = ["v1beta", "v1"];
  let lastError = null;
  for (const ver of versions) {
    try {
      const models = [];
      let pageToken = "";
      let pageCount = 0;
      do {
        // 診断用 URL（APIキーはマスクして出力しない）
        const diagUrl =
          `https://generativelanguage.googleapis.com/${ver}/models?key=***&pageSize=100` +
          (pageToken ? `&pageToken=***` : "");
        let url =
          `https://generativelanguage.googleapis.com/${ver}/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
        if (pageToken) {
          url += `&pageToken=${encodeURIComponent(pageToken)}`;
        }
        const res = await fetch(url);
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          const errMsg = errJson.error?.message || `HTTP ${res.status}`;
          const errStatus = errJson.error?.status || null;
          const errCode = errJson.error?.code || null;
          // APIキー無効・権限不足・その他を区別
          let keyIssue = "other";
          if (res.status === 400 || res.status === 401 || res.status === 403) {
            const lower = String(errMsg).toLowerCase();
            if (lower.includes("api key") || lower.includes("api_key") || errStatus === "INVALID_ARGUMENT" || errStatus === "UNAUTHENTICATED") {
              keyIssue = "invalid_or_missing_key";
            } else if (errStatus === "PERMISSION_DENIED" || res.status === 403) {
              keyIssue = "permission_denied";
            }
          }
          void spDiagBgLog("model-list-diag", {
            stage: "http_error",
            apiVersion: ver,
            url: diagUrl,
            httpStatus: res.status,
            errorStatus: errStatus,
            errorCode: errCode,
            keyIssue,
            message: String(errMsg).slice(0, 200)
          });
          throw new Error(errMsg);
        }
        const data = await res.json();
        if (data.models && Array.isArray(data.models)) {
          models.push(...data.models);
          pageCount++;
        }
        pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
      } while (pageToken);
      void spDiagBgLog("model-list-diag", {
        stage: "list_fetched",
        apiVersion: ver,
        modelCount: models.length,
        pageCount,
        empty: models.length === 0
      });
      if (models.length > 0) {
        return { apiVersion: ver, models, pageCount };
      }
    } catch (e) {
      lastError = e;
    }
  }
  void spDiagBgLog("model-list-diag", {
    stage: "list_fetch_failed",
    reason: lastError?.message || "不明なエラー"
  });
  throw new Error(`モデル一覧の取得に失敗しました: ${lastError?.message || "不明なエラー"}`);
}

/**
 * 許可リストと一覧の照合結果を診断ログに出す（読み取り専用・APIキーは出さない）。
 * 共通候補ゼロの理由を「一覧空」「generateContent 非対応」「ID不一致」で切り分ける。
 */
function logAllowlistIntersectionDiag(listed, ids) {
  if (!spModelSel) return;
  const allowlist = spModelSel.candidateIdsInOrder();
  const listedIds = (listed.models || []).map((m) => String(m.name || m.id || "").replace(/^models\//, ""));
  const listedSet = new Set(listedIds);
  const genContentIds = (listed.models || [])
    .filter((m) => {
      const methods = m.supportedGenerationMethods || m.methods || [];
      return Array.isArray(methods) && methods.includes("generateContent");
    })
    .map((m) => String(m.name || m.id || "").replace(/^models\//, ""));
  const genContentSet = new Set(genContentIds);
  const missingFromList = allowlist.filter((id) => !listedSet.has(id));
  const noGenerateContent = allowlist.filter((id) => listedSet.has(id) && !genContentSet.has(id));
  let reason = "ok";
  if (listedIds.length === 0) reason = "list_empty";
  else if (ids.length === 0 && noGenerateContent.length > 0) reason = "no_generate_content";
  else if (ids.length === 0) reason = "allowlist_not_in_list";
  void spDiagBgLog("model-allowlist-diag", {
    apiVersion: listed.apiVersion,
    listCount: listedIds.length,
    allowlistCount: allowlist.length,
    intersectCount: ids.length,
    reason,
    allowlist,
    missingFromList,
    noGenerateContent,
    listSample: listedIds.slice(0, 20)
  });
}

/**
 * 許可リスト ∩ 一覧（generateContent）のみ返す。許可リスト順。
 */
async function fetchAvailableGeminiModels(apiKey) {
  const listed = await fetchGeminiModelsListRaw(apiKey);
  if (!spModelSel) {
    return (listed.models || []).map((m) => ({
      id: (m.name || "").replace(/^models\//, ""),
      displayName: m.displayName || m.name,
      apiVersion: listed.apiVersion
    }));
  }
  const ids = spModelSel.intersectLiteWithApiModels(listed.models);
  logAllowlistIntersectionDiag(listed, ids);
  geminiRuntime.listCache = { at: Date.now(), availableIds: ids, apiVersion: listed.apiVersion };
  await persistGeminiRuntime();
  return ids.map((id) => {
    const src = (listed.models || []).find((m) => (m.name || "").replace(/^models\//, "") === id);
    return {
      id,
      displayName: (src && src.displayName) || id,
      apiVersion: listed.apiVersion
    };
  });
}

/**
 * 一覧取得に失敗しても、稼働中のモデルは維持する。
 */
async function ensureGeminiActiveFromList(apiKey, options) {
  if (!spModelSel) return getGeminiStandardModelId();
  const opts = options || {};
  const forceListRefetch = opts.forceListRefetch === true;
  return withGeminiModelOps(async () => {
    spModelSel.sanitizeRuntimeModels(geminiRuntime);
    const haltBlocks =
      spModelSel.isGeminiHalted(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime);
    if (haltBlocks && !forceListRefetch) {
      return null;
    }
    const now = Date.now();
    const hasList =
      !forceListRefetch &&
      geminiRuntime.listCache &&
      Array.isArray(geminiRuntime.listCache.availableIds);
    if (hasList) {
      const reeval = spModelSel.reevaluateHaltAndPick(
        geminiRuntime,
        geminiRuntime.listCache.availableIds,
        now
      );
      if (reeval) {
        await persistGeminiRuntime();
        return reeval;
      }
      if (!spModelSel.isGeminiHalted(geminiRuntime)) {
        const current = spModelSel.getActiveModelId(geminiRuntime, now);
        if (current) {
          await persistGeminiRuntime();
          return current;
        }
      }
    }
    const runList = async () => {
      try {
        const listed = await fetchGeminiModelsListRaw(apiKey);
        const ids = spModelSel.intersectLiteWithApiModels(listed.models);
        logAllowlistIntersectionDiag(listed, ids);
        geminiRuntime.listCache = { at: Date.now(), availableIds: ids, apiVersion: listed.apiVersion };
        const picked = spModelSel.reevaluateHaltAndPick(geminiRuntime, ids, now);
        await persistGeminiRuntime();
        return picked;
      } catch (e) {
        void spDiagBgLog("model-list-fetch-failed", { message: e.message });
      }
      const fallback = spModelSel.getActiveModelId(geminiRuntime, now);
      if (fallback) {
        bgActivateGeminiModel(fallback, "list_fallback");
        await persistGeminiRuntime();
      }
      return fallback;
    };
    if (geminiListExploreInFlight) {
      return geminiListExploreInFlight;
    }
    geminiListExploreInFlight = runList().finally(() => {
      geminiListExploreInFlight = null;
    });
    return geminiListExploreInFlight;
  });
}

/**
 * APIキーの疎通確認
 */
async function handleTestApiKey({ engine, apiKey, apiType }) {
  if (engine === "gemini") {
    if (!apiKey) throw new Error("Gemini APIキーが入力されていません。");

    await reconcileGeminiRuntimeForApiKey(apiKey);
    if (
      spModelSel &&
      spModelSel.isGeminiHalted(geminiRuntime) &&
      spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime)
    ) {
      await ensureGeminiActiveFromList(apiKey, { forceListRefetch: true });
    }

    let listFetch = { ok: false, rawCount: 0, intersectionIds: [], apiVersion: null, pageCount: 0 };
    try {
      const listed = await fetchGeminiModelsListRaw(apiKey);
      listFetch.ok = true;
      listFetch.rawCount = (listed.models || []).length;
      listFetch.apiVersion = listed.apiVersion || null;
      listFetch.pageCount = listed.pageCount || 1;
      listFetch.intersectionIds = spModelSel
        ? spModelSel.intersectLiteWithApiModels(listed.models)
        : [];
      geminiRuntime.listCache = {
        at: Date.now(),
        availableIds: listFetch.intersectionIds,
        apiVersion: listFetch.apiVersion
      };
      if (spModelSel && listFetch.intersectionIds.length > 0) {
        spModelSel.reevaluateHaltAndPick(geminiRuntime, listFetch.intersectionIds, Date.now());
      }
      await persistGeminiRuntime();
    } catch (e) {
      throw new Error(`【一覧取得失敗】${e.message}`);
    }

    const report = spModelSel
      ? spModelSel.buildCandidatePipelineReport(geminiRuntime, listFetch)
      : null;

    if (!listFetch.intersectionIds.length) {
      const detail = report && spModelSel ? spModelSel.formatPipelineReportShort(report) : "";
      throw new Error(
        `【一覧取得成功・利用可能候補なし】許可リストと一覧 API の積集合が空です。${detail}`
      );
    }

    const model =
      geminiRuntime.activeModelId || (await ensureGeminiActiveFromList(apiKey));
    if (!model) {
      const detail = report && spModelSel ? spModelSel.formatPipelineReportShort(report) : "";
      throw new Error(
        `【一覧取得成功・翻訳モデル未選択】generateContent 対応候補はありますが、停止・除外のため選択できません。${detail}`
      );
    }

    const switchNote = geminiRuntime.lastSwitchReason ? `（理由: ${geminiRuntime.lastSwitchReason}）` : "";
    return {
      message: `【接続成功・モデル選択済み（翻訳生成は未確認）】${model}${switchNote}`,
      activeModel: model,
      availableModels: listFetch.intersectionIds,
      candidateReport: report
    };
  } else if (engine === "deepl") {
    if (!spDeepL) throw new Error("DeepL クライアントが利用できません。");
    const authKey = spDeepL.resolveDeepLAuthKeyOrThrow(apiKey);
    const url = spDeepL.buildDeepLUsageUrl(apiType);
    const headers = spDeepL.buildDeepLAuthorizationHeader(authKey);
    const response = await fetch(url, { method: "GET", headers });
    if (!response.ok) {
      let detail = null;
      try {
        detail = await response.json();
      } catch (_e) {
        detail = null;
      }
      throw spDeepL.createDeepLHttpError(response.status, detail);
    }
    const data = await response.json();
    return {
      message: spDeepL.formatDeepLUsageMessage(data, apiType)
    };
  }
  throw new Error("未知の翻訳エンジンです。");
}

/**
 * 一括翻訳処理
 */
function buildDiagLines(texts, lineMeta, style, engine) {
  const list = Array.isArray(texts) ? texts : [];
  const applied = speechProfileApplies(engine, style);
  if (!applied) {
    return list.map((_, index) => ({
      index,
      profileApplied: false,
      engine: engine || null,
      style: style || null
    }));
  }
  return alignLineMeta(list, lineMeta).map((line) => ({
    index: line.index,
    id: line.id,
    speaker: line.speaker,
    priority: line.priority,
    firstPerson: line.firstPerson || "省略",
    profileApplied: true,
    engine: "gemini",
    style: style || null,
    directive: line.explicit || (line.priority === "neutral"
      ? NEUTRAL_LINE_NOTE
      : "確認済みプロファイル。固有指定はない。")
  }));
}

function createTranslationJobControl(request) {
  const fallbackMs = 120000;
  const jobDeadlineMs = typeof request.jobDeadlineMs === "number" && request.jobDeadlineMs > 0
    ? request.jobDeadlineMs
    : fallbackMs;
  const startedAt = Date.now();
  const deadlineAt = startedAt + jobDeadlineMs;
  const abortController = new AbortController();
  const abortTimer = setTimeout(() => {
    abortController.abort();
  }, jobDeadlineMs);
  if (abortTimer && typeof abortTimer.unref === "function") {
    abortTimer.unref();
  }
  return {
    abortSignal: abortController.signal,
    deadlineAt,
    requestedModel: request.modelName || null,
    dispose() {
      clearTimeout(abortTimer);
    },
    assertActive() {
      if (abortController.signal.aborted || Date.now() >= deadlineAt) {
        const err = new Error("Translation job deadline exceeded");
        err.isRetryable = false;
        throw err;
      }
    }
  };
}

/**
 * lineMeta から送信元 requestId 配列を取り出す（補完しない）。
 * - 件数不一致・欠落・重複があれば ok:false（外部API送信前に拒否する）
 * - 送信元 ID をそのまま往復させるため、新しい ID を生成しない
 * @returns {{ok: boolean, ids: string[], reason?: string}}
 */
function collectRequestIdsForBatch(lineMeta, count) {
  const rows = Array.isArray(lineMeta) ? lineMeta : [];
  const total = typeof count === "number" ? count : rows.length;
  if (rows.length !== total) {
    return { ok: false, ids: [], reason: "count_mismatch" };
  }
  const ids = [];
  const seen = new Set();
  for (let i = 0; i < total; i++) {
    const row = rows[i];
    const id = row && typeof row.requestId === "string" ? row.requestId.trim() : "";
    if (!id) {
      return { ok: false, ids: [], reason: "missing_request_id" };
    }
    if (seen.has(id)) {
      return { ok: false, ids: [], reason: "duplicate_request_id" };
    }
    seen.add(id);
    ids.push(id);
  }
  return { ok: true, ids };
}

async function handleTranslateBatch(request) {
  const {
    engine,
    apiKey,
    apiType,
    texts,
    style,
    targetLang,
    modelName,
    lineMeta,
    contextPackets,
    contextTranslationEnabled,
    diag
  } = request;
  if (!texts || texts.length === 0) return { translationsKeyed: [] };

  const deeplModelToken = apiType === "pro" ? "deepl-pro" : "deepl-free";
  const requestedModel = engine === "gemini"
    ? (modelName || getGeminiStandardModelId())
    : (typeof modelName === "string" && modelName.trim() ? modelName.trim() : deeplModelToken);

  const job = createTranslationJobControl(request);
  try {
    job.assertActive();
    if (engine === "gemini") {
      // 外部API送信前に requestId の欠落・重複・件数不一致を拒否する
      const geminiIdCheck = collectRequestIdsForBatch(lineMeta, texts.length);
      if (!geminiIdCheck.ok) {
        const err = new Error(`requestId が不足しているため応答を受理できません (${geminiIdCheck.reason})`);
        err.isRetryable = false;
        err.failureStage = "pre_call_request_id";
        throw err;
      }
      const gate = await prepareGeminiTranslationGate(apiKey, requestedModel);
      if (!gate.ok) throw makeNoEligibleGeminiError();
      await waitForGeminiSendPause(job);
      const result = await translateWithGemini(
        texts,
        apiKey,
        style,
        targetLang,
        requestedModel,
        lineMeta,
        contextTranslationEnabled === true ? contextPackets : null,
        job
      );
      if (diag === true) result.diagLines = buildDiagLines(texts, lineMeta, style, "gemini");
      result.requestedModel = requestedModel;
      result.activeModelId = result.usedModel || getGeminiStandardModelId();
      result.modelSwitchReason = geminiRuntime.lastSwitchReason || null;
      return result;
    }
    const contract = getBatchResponseContract();
    const idCheck = collectRequestIdsForBatch(lineMeta, texts.length);
    if (!idCheck.ok) {
      const err = new Error(`requestId が不足しているため応答を受理できません (${idCheck.reason})`);
      err.isRetryable = false;
      throw err;
    }
    const requestIds = idCheck.ids;
    const positional = await translateWithDeepL(texts, apiKey, apiType, targetLang, job);
    if (!contract) {
      throw new Error("batch response contract unavailable");
    }
    const wrapped = contract.wrapPositionalTranslationsAsKeyed(requestIds, positional);
    if (!wrapped.ok) {
      const err = new Error(`DeepL応答検証失敗: ${wrapped.reason || "unknown"}`);
      err.isRetryable = true;
      throw err;
    }
    const result = {
      translationsKeyed: wrapped.rows,
      usedModel: deeplModelToken,
      requestedModel
    };
    if (diag === true) result.diagLines = buildDiagLines(texts, lineMeta, style, "deepl");
    return result;
  } finally {
    job.dispose();
  }
}

// 確認済み話者だけの口調表。性別ラベルでは語尾を強制しない。
// 表に無い名前は中立。本文中の人名からは引かない。
const SPEECH_PROFILES = {
  Cartman: {
    firstPerson: "おいら",
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "一人称は「おいら」だけ。あたし、私、俺、オレは使わない。語尾の見本は「だぜ」「じゃねえよ」で、毎文には付けない。"
  },
  Stan: {
    firstPerson: "オレ",
    politeness: "くだけ",
    casualness: "普通",
    tendency: "中立",
    explicit: null
  },
  Kyle: {
    firstPerson: "僕",
    politeness: "くだけ",
    casualness: "普通",
    tendency: "中立",
    explicit: "基本の一人称は「僕」。怒っても「オレ」へ変えない。"
  },
  Kenny: {
    firstPerson: null,
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "字幕の内容は訳す。一人称の指定はないので、省略できるときは省略する。"
  },
  Butters: {
    firstPerson: "ぼく",
    politeness: "やわらか",
    casualness: "弱い",
    tendency: "中立",
    explicit: "見本の「なんだもん」「だよぅ」は毎回付けない。"
  },
  Randy: {
    firstPerson: "俺",
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "ハイテンションでも一人称は「俺」のまま。"
  },
  Garrison: {
    firstPerson: "私",
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: "皮肉は可。見本の語尾を毎文には使わない。"
  },
  Sharon: {
    firstPerson: "私",
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: "一人称は「私」。怒っても変えない。「だわ」「かしら」は乱用しない。"
  },
  Sheila: {
    firstPerson: "私",
    politeness: "強い",
    casualness: "弱い",
    tendency: "中立",
    explicit: "一人称は「私」。語尾の見本を毎文には付けない。"
  },
  Liane: {
    firstPerson: "私",
    politeness: "やわらか",
    casualness: "弱い",
    tendency: "中立",
    explicit: "息子への呼びかけに「ママ」を使える。一人称の基本は「私」。"
  },
  Wendy: {
    firstPerson: "あたし",
    politeness: "普通",
    casualness: "ひかえめ",
    tendency: "中立",
    explicit: "一人称は「あたし」。怒っても「オレ」「俺」にしない。「だわ」「かしら」は乱用しない。"
  }
};

/** 既存フィクション字幕向けの作品文脈（kotera スタイル先頭） */
const FICTION_SUBTITLE_TRANSLATION_PREAMBLE = `これは既存フィクション作品の字幕翻訳です。
原文に含まれる皮肉、ユーモア、罵倒、侮辱、下品さ、攻撃性、
キャラクターの口調は、日本語でも可能な限り保持してください。
内容を検閲、緩和、削除、道徳化、説明加筆しないでください。
ただし、原文に存在しない差別表現、性的表現、暴力表現を
新たに追加してはいけません。`;

const KOTERA_PURPOSE = `A. 翻訳の目的
日本版に近い人物の口調を保ちつつ、原文の意味を正確に伝える自然で読みやすい日本語字幕にする。
短い会話・よいテンポ。冗談・罵倒・怒り・くだけた強さは落とさない（小寺陽子節の意訳感を参考にするが、公式台本の全文再現を保証しない）。
話者不明・複数話者の行では人物口調の再現（A・C）より D の話者不明ルールを優先する。`;

const KOTERA_ACCURACY = `B. 正確さ
否定・疑問・提案・条件・主語・目的語を取り違えない。原文にない説明やジョーク、呼びかけ（「おい」「ねえ」等の相手呼び）、主語、罵倒、台詞を足さない。
比喩・理由・場面設定を原文にない情報で膨らませない。要約しすぎて別のジョークやセリフに作り変えない。
皮肉・罵倒・性的表現などを勝手に穏当化しない。意訳は意味と笑いの機能を保つ範囲にする。
自然な日本語になる場合、不要な代名詞は省略してよい。
罵倒・スラングはリズムの良い日本語の生きた表現へ意訳してよい（直訳の「くそ」一句に寄せないだけ）。

${SLANG_TRANSLATION_NOTE}`;

const nameGlossaryApi = typeof SpCharacterNameGlossary !== "undefined" ? SpCharacterNameGlossary : null;
const PROPER_NOUN_GLOSSARY = nameGlossaryApi
  ? nameGlossaryApi.formatCharacterNameGlossaryPrompt()
  : "";

const KOTERA_CHARACTER_VOICE = `C. 人物の口調
確認済み話者の行だけ、下記【口調プロファイル】と行ごとの口調指定を適用する。
話者プレフィックス [名前] がある行はその話者を優先する。訳文に [話者名] は残さない。
本文の人名・I/my/me・Cartman 等の登場だけでは話者を決めない。呼びかけ（相手への名前）と自分の一人称を混同しない。
引用・物まね・他人のセリフの再現は、話者の一人称で行全体を置換しない。怒りや罵倒だけで一人称を変えない。
感情が強くなっても、根拠なく別キャラの一人称・語尾へ変えない。
同一確認済み話者が連続する行だけ、プロファイルの一人称・語尾を揃える（話者不明行は前後から引き継がない）。
カートマン一人称「おいら」は SPEECH_PROFILES / 固有指定どおり（他話者へ広げない）。
確認済み女性話者の行に、根拠なく絶対に男口調（オレ／俺／〜だぜ 等）を当てない。
角括弧の [Kenny mumbles] 等は発声説明であり、Kenny の話者確定根拠にしない（voice／<v>／先頭 [Kenny] ラベルのみ）。`;

const UNKNOWN_SPEAKER_RULES = `D. 話者不明（speaker=不明 / priority=neutral）
B（正確さ）と A（字幕としての自然さ）を適用する。人物プロファイル・キャラ参照見本は当てない（本ルールは行ブロックより優先）。
男性キャラの口調を既定にしない。根拠なく性別・人物像を補わない。一人称は自然に省略可。過度な役柄語尾を付けない。
my/I/me/our や my present 等の所有・発話内容だけから話者の「あたし」「オレ」「僕」を足さない（三人称の描写と話者自身を混同しない）。
中立＝敬語化・無感情化・罵倒や冗談の削除ではない。前後行と同一人物とは限らないので口調を引き継がない。

【向き例（固定訳・正誤判定ではない）】
実視聴で改善方向を確認した例：Stan, you know → スタン、あのね（避：なぁスタン／おいスタン 等の根拠ない男性呼びかけ型）
We should go on a cruise or something. → クルーズにでも行こうよ（避：オレたち、クルーズにでも行こうぜ）
話者未確定の一般例：Hey, Stan. → ねえ、スタン。／スタン、ちょっと（避：おい、スタン。／なぁ、スタン）
So you're all right? → それじゃ、大丈夫なの？／もう大丈夫？（避：おい、大丈夫なの？ 等、原文にない呼びかけ）`;

const KOTERA_OUTPUT_NOTE = `E. 出力契約（kotera）
出力は requestId 付きオブジェクト配列のみ（[{"requestId":"...","text":"..."}]）。文字列だけの配列は不可。
行ごとの口調指定の id と出力の requestId を対応させる。訳文を別の cue へ移さない。
結合・削除・並べ替えは行わない。文脈説明欄を訳文に混ぜない。
${MULTI_UTTERANCE_TRANSLATION_RULE}`;

const KOTERA_SUBTITLE_STYLE = KOTERA_PURPOSE;

const NEUTRAL_LINE_NOTE = "話者不明：字幕スタイルのみ。プロファイルの一人称・呼びかけ・語尾を付けない。";
const MULTI_SPEAKER_LINE_NOTE =
  "複数話者cue：単一人物の口調・一人称を行全体に適用しない。話者不明ルールに準じる。";

function speechProfileApplies(engine, style) {
  return engine === "gemini" && style === "kotera";
}

function resolveSpeechProfile(speaker) {
  const raw = typeof speaker === "string" ? speaker.trim() : "";
  const neutral = {
    speaker: raw || null,
    priority: "neutral",
    firstPerson: null,
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: null
  };
  if (!raw) return neutral;
  const key = Object.keys(SPEECH_PROFILES).find((name) => name.toLowerCase() === raw.toLowerCase());
  if (!key) return neutral;
  const profile = SPEECH_PROFILES[key];
  return {
    speaker: key,
    priority: profile.explicit ? "explicit" : "profile",
    firstPerson: profile.firstPerson,
    politeness: profile.politeness,
    casualness: profile.casualness,
    tendency: profile.tendency,
    explicit: profile.explicit
  };
}

function speakerFromOwnPrefix(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^\[([^\]\r\n]+)\]\s+/);
  return match ? match[1].trim() : null;
}

function alignLineMeta(texts, lineMeta) {
  const list = Array.isArray(texts) ? texts : [];
  const hasMeta = Array.isArray(lineMeta);
  return list.map((text, index) => {
    const meta = hasMeta ? lineMeta[index] : null;
    let speaker = null;
    let cueId = null;
    let multiSpeaker = false;
    if (hasMeta && meta && typeof meta === "object") {
      if (meta.multiSpeaker === true) multiSpeaker = true;
      if (typeof meta.speaker === "string" && meta.speaker.trim()) speaker = meta.speaker.trim();
      if (typeof meta.id === "string" && meta.id.trim()) cueId = meta.id.trim();
    } else if (!hasMeta) {
      speaker = speakerFromOwnPrefix(text);
    }
    if (multiSpeaker) {
      return {
        index,
        id: cueId || `batch-${index}`,
        idSource: cueId ? "cue" : "batch",
        speaker: null,
        priority: "neutral",
        firstPerson: null,
        politeness: "普通",
        casualness: "普通",
        tendency: "中立",
        explicit: MULTI_SPEAKER_LINE_NOTE,
        multiSpeaker: true
      };
    }
    const profile = resolveSpeechProfile(speaker);
    return {
      index,
      id: cueId || `batch-${index}`,
      idSource: cueId ? "cue" : "batch",
      speaker: profile.speaker,
      priority: profile.priority,
      firstPerson: profile.firstPerson,
      politeness: profile.politeness,
      casualness: profile.casualness,
      tendency: profile.tendency,
      explicit: profile.explicit
    };
  });
}

const PROFILE_GUIDE_HEADER = `【口調プロファイル（確認済み話者の行のみ。未登録キャラを公式準拠と断定しない）】
優先順位：1. キャラクター固有指定 2. 確認済み話者プロファイル 3. 引用・場面で実際の発言者 4. 不明なら D. 話者不明ルール。
話者不明にはプロファイルを当てない。本文・呼びかけの人名は話者ではない（相手名と一人称を混同しない）。`;

function profileGuideRow(name) {
  const profile = SPEECH_PROFILES[name];
  if (!profile) return "";
  const firstPerson = profile.firstPerson || "省略可";
  const note = profile.explicit || "固有指定なし。基本の一人称と丁寧さだけを使う。";
  return `- ${name}: 一人称「${firstPerson}」、丁寧さ「${profile.politeness}」、くだけ「${profile.casualness}」、表現傾向「${profile.tendency}」。${note}`;
}

function lineEligibleForProfileGuide(line) {
  if (!line || line.multiSpeaker) return false;
  if (line.priority !== "profile" && line.priority !== "explicit") return false;
  return typeof line.speaker === "string" && line.speaker.length > 0;
}

function collectSpeakersForProfileGuide(alignedLines) {
  const seen = new Set();
  const speakers = [];
  const list = Array.isArray(alignedLines) ? alignedLines : [];
  for (const line of list) {
    if (!lineEligibleForProfileGuide(line)) continue;
    const name = line.speaker;
    if (seen.has(name)) continue;
    seen.add(name);
    speakers.push(name);
  }
  return speakers;
}

/**
 * @param {string[]|undefined} speakerNames - 省略時は全登録話者（テスト・一覧用）。空配列は口調ガイドなし。
 */
function formatSpeechProfileGuide(speakerNames) {
  let names;
  if (speakerNames === undefined) {
    names = Object.keys(SPEECH_PROFILES);
  } else if (!Array.isArray(speakerNames) || speakerNames.length === 0) {
    return "";
  } else {
    names = [];
    const seen = new Set();
    for (const raw of speakerNames) {
      if (typeof raw !== "string") continue;
      const key = Object.keys(SPEECH_PROFILES).find(
        (name) => name.toLowerCase() === raw.trim().toLowerCase()
      );
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.push(key);
    }
  }
  if (names.length === 0) return "";
  const rows = names.map(profileGuideRow).filter(Boolean);
  if (rows.length === 0) return "";
  if (Array.isArray(speakerNames)) {
    return `${PROFILE_GUIDE_HEADER}
【本バッチで口調プロファイルを適用する話者】${names.join("、")}
${rows.join("\n")}`;
  }
  return `${PROFILE_GUIDE_HEADER}
${rows.join("\n")}`;
}

function formatSpeechDirectiveBlock(texts, lineMeta) {
  const lines = alignLineMeta(texts, lineMeta);
  const body = lines.map((line) => {
    const firstPerson = line.firstPerson || "省略";
    const note = line.explicit || (line.priority === "neutral"
      ? NEUTRAL_LINE_NOTE
      : "確認済みプロファイル。固有指定はない。");
    const speaker = line.speaker || "不明";
    return `${line.index}\tid=${line.id}\tspeaker=${speaker}\tpriority=${line.priority}\tfirstPerson=${firstPerson}\ttendency=${line.tendency}\t${note}`;
  }).join("\n");
  return `【行ごとの口調指定（id は出力の requestId と対応。訳文にこの欄を残さない）】
speaker=不明 / priority=neutral の行は、上記話者不明ルールをキャラクター辞書より優先する。
引用や他人の発言の再現は、話者の一人称で行全体を置換しない。
${body}
`;
}

function formatContextReferenceBlock(contextPackets, lineMeta) {
  const packets = Array.isArray(contextPackets) ? contextPackets : [];
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  const sections = [];
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    if (!pkt || !pkt.target) continue;
    const m = meta[i] || {};
    const ctxLines = (pkt.context || []).map((row) => ({
      role: row.role,
      cueId: row.cueId,
      text: row.text
    }));
    const rid = m.requestId || `line-${i}`;
    sections.push(
      `${i}\ttargetRequestId=${rid}\ttargetCueId=${pkt.target.cueId}\n参照のみ:\n${JSON.stringify(ctxLines)}`
    );
  }
  if (sections.length === 0) return "";
  return `【参照文脈（翻訳出力は対象 requestId のみ。文脈 cue の訳文・追加 requestId 禁止）】
${sections.join("\n\n")}
`;
}

function buildTranslationPrompt(systemPrompt, chunkTexts, lineMeta, includeProfiles, includeRequestIds, contextPackets) {
  const texts = Array.isArray(chunkTexts) ? chunkTexts : [];
  const contract = getBatchResponseContract();
  let profileSection = "";
  if (includeProfiles) {
    const aligned = alignLineMeta(texts, lineMeta);
    const speakers = collectSpeakersForProfileGuide(aligned);
    const guide = formatSpeechProfileGuide(speakers);
    if (guide) profileSection = `${guide}\n\n`;
  }
  const directive = includeProfiles ? formatSpeechDirectiveBlock(texts, lineMeta) : "";
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  let idBlock = "";
  if (includeRequestIds) {
    // 送信元 requestId をそのままプロンプトに出す（補完しない）。
    // 欠落・重複がある場合は解析側で拒否されるため、ここでは補完しない。
    const idCheck = collectRequestIdsForBatch(meta, texts.length);
    if (contract && contract.formatRequestIdBlock && idCheck.ok) {
      idBlock = contract.formatRequestIdBlock(texts, meta);
    } else {
      idBlock = formatSimpleLineIdBlock(texts, lineMeta);
    }
  }
  const ctxBlock = formatContextReferenceBlock(contextPackets, lineMeta);
  const ctxRules = ctxBlock ? `\n${CONTEXT_REFERENCE_TRANSLATION_NOTE}\n` : "";
  return `${systemPrompt}
${profileSection}${directive}${ctxBlock}${ctxRules}${idBlock}
【翻訳対象の英語台詞（対象のみ・${texts.length}件。件数は変えない）】:
${JSON.stringify(texts, null, 2)}
`;
}

function buildCueRetryDiagFromResponseSafety(responseSafety) {
  const safety =
    responseSafety && typeof responseSafety === "object" ? responseSafety : null;
  const ratings = safety && safety.safetyRatings ? safety.safetyRatings : null;
  return {
    outcome: "success",
    finishReason: safety && safety.finishReason ? safety.finishReason : null,
    failureStage: null,
    geminiErrorKind: null,
    safetyRatings: ratings,
    harassmentHate: pickHarassmentHateFromRatings(ratings),
    promptBlockReason: safety && safety.promptBlockReason ? safety.promptBlockReason : null
  };
}

function buildCueRetryDiagFromError(err) {
  if (!err || typeof err !== "object") {
    return {
      outcome: "failed",
      finishReason: null,
      failureStage: null,
      geminiErrorKind: null,
      safetyRatings: null,
      harassmentHate: pickHarassmentHateFromRatings(null),
      promptBlockReason: null
    };
  }
  const ratings = err.safetyRatings || null;
  return {
    outcome: "failed",
    finishReason: typeof err.finishReason === "string" ? err.finishReason : null,
    failureStage: typeof err.failureStage === "string" ? err.failureStage : null,
    geminiErrorKind: typeof err.geminiErrorKind === "string" ? err.geminiErrorKind : null,
    safetyRatings: ratings,
    harassmentHate: pickHarassmentHateFromRatings(ratings),
    promptBlockReason:
      typeof err.promptBlockReason === "string" ? err.promptBlockReason : null
  };
}

/**
 * SAFETY ブロック後: バッチを cue 単位で再送し、必要時のみ最小マスキング（送信原文のみ）。
 */
async function recoverGeminiChunkAfterContentBlock(blockErr, chunk, callOpts) {
  const texts = Array.isArray(chunk.texts) ? chunk.texts : [];
  const meta = Array.isArray(chunk.meta) ? chunk.meta : [];
  const ctxArr = Array.isArray(chunk.ctx) ? chunk.ctx : null;
  if (!texts.length) throw blockErr;

  const {
    apiKey,
    systemPrompt,
    includeProfiles,
    includeRequestIds,
    jobCtl,
    modelName,
    pinEval
  } = callOpts;

  void spDiagEmit("gemini-safety-recovery", {
    phase: "batch_split_start",
    finishReason: blockErr.finishReason || null,
    promptBlockReason: blockErr.promptBlockReason || null,
    safetyRatings: blockErr.safetyRatings || null,
    harassmentHate: pickHarassmentHateFromRatings(blockErr.safetyRatings),
    blockedRequestIds: Array.isArray(blockErr.blockedRequestIds)
      ? blockErr.blockedRequestIds.slice()
      : null,
    blockedBatchTexts: Array.isArray(blockErr.blockedBatchTexts)
      ? blockErr.blockedBatchTexts.slice()
      : null,
    cueCount: texts.length
  });

  const recovered = [];
  const cueResults = [];
  let usedModel = blockErr.attemptedModelId || null;

  for (let i = 0; i < texts.length; i++) {
    jobCtl?.assertActive?.();
    const originalText = typeof texts[i] === "string" ? texts[i] : String(texts[i] ?? "");
    const singleMeta = meta[i] ? [meta[i]] : [];
    const singleCtx = ctxArr && ctxArr[i] != null ? [ctxArr[i]] : null;
    const requestId =
      meta[i] && typeof meta[i].requestId === "string" ? meta[i].requestId : null;
    let cueRow = null;
    let maskingApplied = false;
    let skipReason = null;
    let cueDiag = null;

    const singleCallOpts = {
      snapshotModel: modelName,
      pinEval
    };

    try {
      const res = await executeGeminiCallWithAdaptiveModel(
        [originalText],
        apiKey,
        systemPrompt,
        singleMeta,
        includeProfiles,
        includeRequestIds,
        singleCtx,
        jobCtl,
        singleCallOpts
      );
      cueRow = res.translationsKeyed && res.translationsKeyed[0] ? res.translationsKeyed[0] : null;
      usedModel = res.usedModel || usedModel;
      if (cueRow && res.responseSafety) {
        cueDiag = buildCueRetryDiagFromResponseSafety(res.responseSafety);
      } else if (cueRow) {
        cueDiag = buildCueRetryDiagFromResponseSafety(null);
      }
    } catch (e1) {
      if (!isGeminiContentBlockedError(e1)) {
        cueDiag = buildCueRetryDiagFromError(e1);
        skipReason = "non_content_error";
      } else {
        const masked =
          spSafetyRec && typeof spSafetyRec.applySafetyMinimalMask === "function"
            ? spSafetyRec.applySafetyMinimalMask(originalText)
            : originalText;
        if (masked !== originalText) {
          maskingApplied = true;
          try {
            const res2 = await executeGeminiCallWithAdaptiveModel(
              [masked],
              apiKey,
              systemPrompt,
              singleMeta,
              includeProfiles,
              includeRequestIds,
              singleCtx,
              jobCtl,
              singleCallOpts
            );
            cueRow =
              res2.translationsKeyed && res2.translationsKeyed[0] ? res2.translationsKeyed[0] : null;
            usedModel = res2.usedModel || usedModel;
            if (cueRow && res2.responseSafety) {
              cueDiag = buildCueRetryDiagFromResponseSafety(res2.responseSafety);
            } else if (cueRow) {
              cueDiag = buildCueRetryDiagFromResponseSafety(null);
            }
          } catch (e2) {
            cueDiag = buildCueRetryDiagFromError(e2);
            skipReason = "masked_retry_failed";
          }
        } else {
          cueDiag = buildCueRetryDiagFromError(e1);
          skipReason = "mask_not_applicable";
        }
      }
    }

    if (!cueDiag) {
      cueDiag = cueRow
        ? buildCueRetryDiagFromResponseSafety(null)
        : buildCueRetryDiagFromError(null);
    }

    void spDiagEmit("gemini-safety-cue-retry", {
      cueIndex: i,
      requestId,
      sourceText: originalText,
      maskingApplied,
      skipReason,
      ...cueDiag
    });

    cueResults.push({
      requestId,
      cueIndex: i,
      sourceText: originalText,
      maskingApplied,
      skipReason,
      ...cueDiag
    });
    if (cueRow) recovered.push(cueRow);
  }

  void spDiagEmit("gemini-safety-recovery", {
    phase: "batch_split_complete",
    successCount: recovered.length,
    failCount: texts.length - recovered.length,
    cueResults
  });

  if (!recovered.length) throw blockErr;
  return {
    translationsKeyed: recovered,
    usedModel: usedModel || getGeminiStandardModelId(),
    partialRecovery: recovered.length < texts.length
  };
}

/**
 * Gemini API による翻訳（小寺陽子・桑原あつし節。口調は確認済み話者のプロファイル）
 */
async function translateWithGemini(texts, apiKey, style = "kotera", targetLang = "JA", modelName = "gemini-3.5-flash-lite", lineMeta = null, contextPackets = null, job = null) {
  if (!apiKey) throw new Error("Gemini APIキーが設定されていません。");
  const jobCtl = job || null;

  let styleInstruction = "";
  if (style === "kotera") {
    styleInstruction = `
【kotera：日本版吹替風（翻訳：小寺陽子、監修：クリスチャン・ストームズ、演出：桑原あつしを参考。全セリフの公式準拠を保証しない）】

${FICTION_SUBTITLE_TRANSLATION_PREAMBLE}

${KOTERA_PURPOSE}

${KOTERA_ACCURACY}

${KOTERA_CHARACTER_VOICE}

${UNKNOWN_SPEAKER_RULES}

${KOTERA_OUTPUT_NOTE}

${PROPER_NOUN_GLOSSARY}

${VOCAL_STAGE_TRANSLATION_NOTE}
`;
  } else if (style === "simple") {
    styleInstruction = `
【スタイル：シンプル日本語字幕（通常利用）】
${SIMPLE_TRANSLATION_DIRECTIVE}

${SLANG_TRANSLATION_NOTE}

${PROPER_NOUN_GLOSSARY}

${VOCAL_STAGE_TRANSLATION_NOTE}
`;
  } else if (style === "extreme") {
    styleInstruction = `
【スタイル：超過激・無修正ネットスラングモード】
Fワード、Sワード、差別的・性的スラングを一切マイルドにせず、過激な日本語ネットスラングで全力で翻訳してください。話者不明の行は性別で口調を分けない。
`;
  } else {
    styleInstruction = `
【スタイル：直訳・英語学習重視モード】
英語の構文やスラングの意味がそのまま分かるように、忠実に翻訳してください。
`;
  }

  const systemPrompt = `あなたは米アニメ「サウスパーク (South Park)」のプロの日本語翻訳家です。
劇中のフィクション台詞として、英語字幕リストを生き生きとした日本語の台詞に翻訳してください。

${styleInstruction}

【最重要ルール】
- 出力は JSON 配列: [{"requestId":"(入力の requestId と同一)","text":"訳文"}, ...] のみ。
- requestId は入力どおり返す。新規生成・変更・省略はしない。
- 要素の結合や分割は絶対に行わず、入力N件に対して必ず出力N件を返してください。
- 出力はJSON配列のみとし、前後に解説等は含めないでください。
- 参照文脈ブロックの台詞は翻訳しない。出力配列は【翻訳対象】と同じ件数・同じ requestId のみ。`;

  const CHUNK_SIZE = 60;
  const includeProfiles = speechProfileApplies("gemini", style);
  const includeRequestIds = Array.isArray(lineMeta) && lineMeta.length > 0;
  const metas = Array.isArray(lineMeta) ? lineMeta : null;
  const ctxPkts = Array.isArray(contextPackets) ? contextPackets : null;
  const chunks = [];
  for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
    chunks.push({
      texts: texts.slice(i, i + CHUNK_SIZE),
      meta: metas ? metas.slice(i, i + CHUNK_SIZE) : null,
      ctx: ctxPkts ? ctxPkts.slice(i, i + CHUNK_SIZE) : null
    });
  }

  const pinEval = spModelSel && spModelSel.batchIsContextEvalComparison(lineMeta);
  const results = [];
  let usedModel = null;

  const chunkCallOpts = {
    apiKey,
    systemPrompt,
    includeProfiles,
    includeRequestIds,
    jobCtl,
    modelName,
    pinEval
  };

  async function runChunk(chunk) {
    try {
      return await executeGeminiCallWithAdaptiveModel(
        chunk.texts,
        apiKey,
        systemPrompt,
        chunk.meta,
        includeProfiles,
        includeRequestIds,
        chunk.ctx,
        jobCtl,
        { snapshotModel: modelName, pinEval }
      );
    } catch (err) {
      if (isGeminiContentBlockedError(err)) {
        return recoverGeminiChunkAfterContentBlock(err, chunk, chunkCallOpts);
      }
      throw err;
    }
  }

  if (chunks.length > 0) {
    jobCtl?.assertActive?.();
    const firstRes = await runChunk(chunks[0]);
    usedModel = firstRes.usedModel;
    results.push(...firstRes.translationsKeyed);

    const remainingChunks = chunks.slice(1);
    const CONCURRENCY = 2;
    for (let i = 0; i < remainingChunks.length; i += CONCURRENCY) {
      jobCtl?.assertActive?.();
      const batch = remainingChunks.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map((chunk) => runChunk(chunk)));
      for (const r of batchResults) {
        usedModel = r.usedModel || usedModel;
        results.push(...r.translationsKeyed);
      }
    }
  }

  return { translationsKeyed: results, usedModel: usedModel || getGeminiStandardModelId() };
}

/**
 * 全候補が除外された時のサマリー診断（読み取り専用・APIキーは出さない）。
 * 各モデルの永久/一時除外と理由を区別して出力する。
 */
function logModelExcludeSummary(attempted) {
  if (!spModelSel) return;
  const now = Date.now();
  if (typeof spModelSel.pruneStaleExcludedMeta === "function") {
    spModelSel.pruneStaleExcludedMeta(geminiRuntime, now);
  }
  // 静的リストだけでなく、一覧から自動取得した Lite も診断に載せる
  // （新 Lite が使われていない原因を切り分けるには、候補実体が可視化されていないと調べられない）。
  const allowlist = spModelSel.listLiteIds(
    (spModelSel.getEligibleIdsFromRuntime(geminiRuntime) || []).concat(
      spModelSel.candidateIdsInOrder()
    )
  );
  const unavailable = (geminiRuntime && geminiRuntime.unavailableModels) || {};
  const excluded = (geminiRuntime && geminiRuntime.excludedUntil) || new Map();
  const excludedMeta =
    geminiRuntime && geminiRuntime.excludedMeta && typeof geminiRuntime.excludedMeta === "object"
      ? geminiRuntime.excludedMeta
      : {};
  const perModel = allowlist.map((id) => {
    const perm = unavailable[id];
    const until = excluded instanceof Map ? excluded.get(id) : excluded[id];
    const meta = excludedMeta[id];
    let state = "eligible";
    if (perm && perm.reason) state = "permanent";
    else if (typeof until === "number" && until > now) state = "temporary";
    const exclusionKind =
      state === "permanent"
        ? perm && perm.reason
          ? perm.reason
          : null
        : state === "temporary" && meta && meta.kind
          ? meta.kind
          : state === "temporary"
            ? "unknown_transient"
            : null;
    return {
      modelId: id,
      state,
      reason: perm && perm.reason ? perm.reason : null,
      exclusionKind,
      excludedSince:
        state === "temporary" && meta && typeof meta.since === "number" ? meta.since : null,
      excludedUntil: typeof until === "number" ? until : null
    };
  });
  void spDiagEmit("model-exclude-summary", {
    stage: "all_candidates_blocked",
    attempted: Array.isArray(attempted) ? attempted.slice() : [],
    perModel,
    runtimeReason: snapshotGeminiReasonContext(),
    modelsCooling: evaluateModelsCooling(now)
  });
}

/**
 * Lite 候補のみを最大候補数まで切替。評価バッチは pin でも Lite 以外へ迂回しない。
 */
async function executeGeminiCallWithAdaptiveModel(
  chunkTexts,
  apiKey,
  systemPrompt,
  lineMeta,
  includeProfiles,
  includeRequestIds,
  contextPackets,
  job,
  options
) {
  const opts = options || {};
  const pinEval = opts.pinEval === true;
  const snapshotModel = opts.snapshotModel ? String(opts.snapshotModel) : null;
  // 静的リスト長は下限。一覧から自動取得した Lite が増えると試行順も伸びるため、
  // これを上限に使うと末尾の Lite（3.1 等）が 1 回も呼ばれない。
  const staticCandidateCount = spModelSel ? spModelSel.candidateIdsInOrder().length : 1;
  let switchCount = 0;
  let lastError = null;
  let sharedQuotaSeen = false;
  const modelsAttempted = [];
  let httpSendCount = 0;

  if (spModelSel && spModelSel.isGeminiHalted(geminiRuntime)) {
    const err = makeNoEligibleGeminiError();
    err.failureStage = "pre_call_halt";
    throw err;
  }

  const models = spModelSel
    ? spModelSel.buildModelAttemptOrder(geminiRuntime, { snapshotModel, pinEval })
    : (() => {
        const id = getGeminiStandardModelId();
        return id ? [id] : [];
      })();

  if (!models.length) {
    // 一覧空/取得失敗/許可リスト不一致を切り分ける診断
    const listCache = geminiRuntime && geminiRuntime.listCache ? geminiRuntime.listCache : null;
    void spDiagBgLog("model-allowlist-diag", {
      stage: "empty_attempt_order",
      hasListCache: !!listCache,
      cachedAvailableIds: listCache && Array.isArray(listCache.availableIds)
        ? listCache.availableIds
        : null,
      cachedApiVersion: listCache ? listCache.apiVersion : null,
      halted: spModelSel ? spModelSel.isGeminiHalted(geminiRuntime) : null,
      haltDetail: geminiRuntime && geminiRuntime.geminiHalt
        ? String(geminiRuntime.geminiHalt.detail || "")
        : null
    });
    // 3モデル全除外時: 各モデルの除外理由を区別して出力
    logModelExcludeSummary(modelsAttempted);
    const err = makeNoEligibleGeminiError();
    err.failureStage = "empty_attempt_order";
    throw err;
  }
  await waitForGeminiSendPause(job);
  const loopOpts = { snapshotModel, pinEval };
  const attemptQueue = models.slice();
  const maxSwitches = Math.max(staticCandidateCount, attemptQueue.length);
  for (let qi = 0; qi < attemptQueue.length && switchCount < maxSwitches; qi++) {
    const model = attemptQueue[qi];
    job?.assertActive?.();
    try {
      await waitForGeminiSendPause(job);
      httpSendCount++;
      const callOut = await executeGeminiCall(
        chunkTexts,
        apiKey,
        systemPrompt,
        model,
        lineMeta,
        includeProfiles,
        includeRequestIds,
        contextPackets,
        job
      );
      const translationsKeyed = callOut.rows;
      if (spModelSel && !pinEval) {
        await withGeminiModelOps(async () => {
          spModelSel.clearModelUnavailable(geminiRuntime, model);
          bgActivateGeminiModel(model, switchCount > 0 ? "switched_after_error" : "success");
          await persistGeminiRuntime();
        });
      }
      return {
        translationsKeyed,
        usedModel: model,
        responseSafety: callOut.responseSafety || null
      };
    } catch (err) {
      lastError = err;
      err.attemptedModelId = err.attemptedModelId || model;
      err.geminiHttpSendCount = httpSendCount;
      err.geminiModelsAttempted = modelsAttempted.concat(err.attemptedModelId ? [err.attemptedModelId] : []);
      // ジョブ期限超過／中断はモデル切替せず即時伝播（一時除外への変換を防ぐ）
      if (err.failureStage === "job_deadline" ||
          (job && job.abortSignal && job.abortSignal.aborted) ||
          (job && typeof job.deadlineAt === "number" && Date.now() >= job.deadlineAt) ||
          /Aborted|deadline exceeded/i.test((err && err.message) || "")) {
        job?.assertActive?.();
        const e = new Error("Translation job deadline exceeded");
        e.isRetryable = false;
        e.failureStage = "job_deadline";
        throw e;
      }
      if (err.failureStage === "gemini_keyed_parse" || err.parseReason) {
        err.modelSwitchEligible = false;
        break;
      }
      if (isGeminiContentBlockedError(err)) {
        err.modelSwitchEligible = false;
        break;
      }
      if (!spModelSel || pinEval) break;
      modelsAttempted.push(model);
      const status = err.status || err.httpStatus || 500;
      const bodyText = err.bodyText || err.message || "";
      const headerRetryMs = typeof err.retryAfterMs === "number" ? err.retryAfterMs : null;
      const cls = spModelSel.enrichClassificationWithRetry(
        spModelSel.classifyGeminiHttpError(status, bodyText),
        bodyText,
        headerRetryMs
      );
      err.geminiErrorKind = cls.kind;
      err.retryAfterMs = cls.retryAfterMs ?? err.retryAfterMs ?? null;
      err.quotaRetryAt = cls.quotaRetryAt ?? err.quotaRetryAt ?? null;
      if (cls.kind === "auth_failure") break;
      if (cls.stopAllCandidates || cls.kind === "shared_quota") {
        sharedQuotaSeen = true;
        break;
      }
      if (!cls.switchable && cls.kind !== "rate_limit_short") break;
      await withGeminiModelOps(async () => {
        const now = Date.now();
        let exclusionType = "none";
        let excludedUntil = null;
        if (cls.permanentUnavailable || cls.kind === "free_tier_limit_zero") {
          spModelSel.markModelUnavailable(geminiRuntime, model, cls.kind);
          exclusionType = "permanent";
        } else if (cls.excludeModel || cls.kind === "rate_limit_short") {
          const until = cls.kind === "rate_limit_short" && spSendPace
            ? spSendPace.rateLimitPauseUntilFromClassification(cls, now)
            : cls.kind === "server_error"
              ? now + SERVER_ERROR_EXCLUDE_MS
              : typeof cls.excludeUntilMs === "number"
                ? cls.excludeUntilMs
                : now + 15 * 60 * 1000;
          spModelSel.excludeModel(geminiRuntime, model, until, cls.kind);
          exclusionType = "temporary";
          excludedUntil = until;
          if (cls.kind === "rate_limit_short" && spSendPace) {
            spSendPace.noteGeminiSendPause(geminiRuntime, until);
          }
        }
        const eligible = spModelSel.getEligibleIdsFromRuntime(geminiRuntime);
        const next = spModelSel.pickFirstUsableCandidate(
          geminiRuntime,
          eligible,
          now
        );
        const haltWouldApply =
          !next &&
          spModelSel.shouldSetHaltWhenNoGeminiCandidate(geminiRuntime, eligible, now, cls.kind);
        let retryHints = null;
        if (spModelSel && typeof spModelSel.parseErrorBody === "function") {
          const parsed = spModelSel.parseErrorBody(bodyText);
          const msgLower = String(parsed.message || "").toLowerCase();
          const retryFromBody =
            typeof spModelSel.parseRetryDelayMsFromDetails === "function"
              ? spModelSel.parseRetryDelayMsFromDetails(parsed.details)
              : null;
          retryHints = {
            hasRetryInfo: retryFromBody != null && retryFromBody > 0,
            retryDelayMsFromBody: retryFromBody,
            messageHasQuota: msgLower.includes("quota"),
            messageHasResourceExhausted:
              msgLower.includes("resource_exhausted") || msgLower.includes("resource exhausted")
          };
        }
        // モデル除外の理由を診断（APIキーは出さない）
        void spDiagEmit("model-exclude-diag", {
          modelId: model,
          httpStatus: status,
          errorCode: err.errorCode ?? err.code ?? null,
          errorStatus: err.errorStatus ?? err.status ?? null,
          kind: cls.kind,
          exclusionType,
          excludedUntil,
          retryAfterMs: cls.retryAfterMs ?? err.retryAfterMs ?? null,
          quotaRetryAt: cls.quotaRetryAt ?? err.quotaRetryAt ?? null,
          retryHints,
          failureCount: modelsAttempted.filter((m) => m === model).length,
          remainingEligible: eligible.length,
          nextModel: next || null,
          haltWouldApply,
          haltSkippedTransient: !next && !haltWouldApply,
          message: String(bodyText).slice(0, 200)
        });
        if (next && next !== model) {
          bgActivateGeminiModel(next, cls.kind);
        } else if (haltWouldApply) {
          // halt を掛ける時点の「全候補の最も早い解除予定」を一緒に記録する。
          // これが無いと content 側は指数バックオフ（60s→300s）で空振りプローブを打つことになる。
          const coolingAtHalt = evaluateModelsCooling(Date.now());
          spModelSel.setGeminiHalt(
            geminiRuntime,
            "no_eligible_model",
            "all_candidates_blocked",
            coolingAtHalt.cooling
              ? { cooling: true, retryAfterMs: coolingAtHalt.retryAfterMs }
              : null
          );
          traceRuntimeReasonUpdate("set_gemini_halt", {
            errorKind: cls.kind,
            detail: "all_candidates_blocked",
            cooling: coolingAtHalt.cooling === true,
            retryAfterMs: coolingAtHalt.retryAfterMs ?? null
          });
        } else if (!next) {
          traceRuntimeReasonUpdate("all_blocked_transient_cooling", {
            errorKind: cls.kind,
            haltSkippedTransient: true
          });
        }
        await persistGeminiRuntime();
      });
      if (cls.kind === "rate_limit_short" && spSendPace) {
        err.isRetryable = true;
        err.geminiSendPauseUntil = spSendPace.getSendPauseUntil(geminiRuntime);
        err.quotaRetryAt = err.geminiSendPauseUntil;
        const next = spModelSel.pickFirstUsableCandidate(
          geminiRuntime,
          spModelSel.getEligibleIdsFromRuntime(geminiRuntime)
        );
        if (next && next !== model) {
          switchCount++;
          const rebuiltRate = spModelSel.buildModelAttemptOrder(geminiRuntime, loopOpts);
          for (const id of rebuiltRate) {
            if (modelsAttempted.includes(id)) continue;
            if (attemptQueue.includes(id)) continue;
            attemptQueue.push(id);
          }
          continue;
        }
        break;
      }
      if (!cls.switchable) break;
      switchCount++;
      const rebuilt = spModelSel.buildModelAttemptOrder(geminiRuntime, loopOpts);
      for (const id of rebuilt) {
        if (modelsAttempted.includes(id)) continue;
        if (attemptQueue.includes(id)) continue;
        attemptQueue.push(id);
      }
      continue;
    }
  }

  if (lastError) {
    if (sharedQuotaSeen) lastError.stopAllCandidates = true;
    lastError.failureStage = lastError.failureStage || "gemini_model_switch";
    if (typeof lastError.geminiHttpSendCount !== "number") {
      lastError.geminiHttpSendCount = httpSendCount;
    }
    if (!Array.isArray(lastError.geminiModelsAttempted) || !lastError.geminiModelsAttempted.length) {
      lastError.geminiModelsAttempted = modelsAttempted.length ? modelsAttempted.slice() : [];
    }
    // 解析失敗（gemini_keyed_parse）は「全候補が除外された」わけではない。
    // モデル除外サマリーを出すと all_candidates_blocked と誤表示されるため、
    // 解析失敗時は解析エラー専用の診断だけを出し、除外サマリーは出さない。
    const isParseFailure =
      lastError.failureStage === "gemini_keyed_parse" || !!lastError.parseReason;
    const isContentBlock = isGeminiContentBlockedError(lastError);
    if (isParseFailure) {
      void spDiagBgLog("gemini-parse-fail", {
        stage: "gemini_keyed_parse",
        modelId: lastError.attemptedModelId || null,
        parseReason: lastError.parseReason || null,
        rowIssue: lastError.rowIssue || null,
        responseKind: lastError.responseKind || null,
        httpSucceeded: lastError.httpSucceeded === true,
        modelsAttempted: Array.isArray(lastError.geminiModelsAttempted)
          ? lastError.geminiModelsAttempted.slice()
          : []
      });
    } else if (isContentBlock) {
      void spDiagEmit("gemini-content-block", {
        failureStage: "gemini_content_blocked",
        modelId: lastError.attemptedModelId || null,
        finishReason: lastError.finishReason || null,
        promptBlockReason: lastError.promptBlockReason || null,
        safetyRatings: lastError.safetyRatings || null,
        harassmentHate: pickHarassmentHateFromRatings(lastError.safetyRatings),
        blockedRequestIds: Array.isArray(lastError.blockedRequestIds)
          ? lastError.blockedRequestIds.slice()
          : null,
        blockedBatchTexts: Array.isArray(lastError.blockedBatchTexts)
          ? lastError.blockedBatchTexts.slice()
          : null,
        httpStatus: lastError.httpStatus ?? 200,
        geminiErrorKind: lastError.geminiErrorKind || "content_blocked",
        httpSucceeded: lastError.httpSucceeded === true,
        modelsAttempted: Array.isArray(lastError.geminiModelsAttempted)
          ? lastError.geminiModelsAttempted.slice()
          : []
      });
    } else {
      logModelExcludeSummary(modelsAttempted);
    }
    if (shouldThrowModelsCoolingAfterAdaptiveExhaustion(lastError, sharedQuotaSeen)) {
      const cooling = evaluateModelsCooling(Date.now());
      if (spModelSel.isGeminiHalted(geminiRuntime)) {
        spModelSel.clearGeminiHalt(geminiRuntime);
        await persistGeminiRuntime();
      }
      const coolErr = makeModelsCoolingError(cooling.retryAfterMs);
      coolErr.geminiHttpSendCount = lastError.geminiHttpSendCount;
      coolErr.geminiModelsAttempted = lastError.geminiModelsAttempted;
      coolErr.failureStage = "gemini_model_switch_cooling";
      throw coolErr;
    }
    throw lastError;
  }
  const ex = new Error("Geminiモデル候補をすべて試行しました");
  ex.failureStage = "gemini_model_exhausted";
  ex.isRetryable = false;
  throw ex;
}

/** テスト互換エイリアス */
async function executeGeminiCallWithFixedModel(chunkTexts, apiKey, systemPrompt, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  return executeGeminiCallWithAdaptiveModel(
    chunkTexts,
    apiKey,
    systemPrompt,
    lineMeta,
    includeProfiles,
    includeRequestIds,
    contextPackets,
    job,
    {}
  );
}

async function executeGeminiCallWithSmartFallback(chunkTexts, apiKey, systemPrompt, preferredModel, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  return executeGeminiCallWithAdaptiveModel(
    chunkTexts,
    apiKey,
    systemPrompt,
    lineMeta,
    includeProfiles,
    includeRequestIds,
    contextPackets,
    job,
    { snapshotModel: preferredModel }
  );
}

function stripModelJsonFence(raw) {
  if (raw == null) return "";
  return String(raw)
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
}

/**
 * 文字列リテラルを考慮して最外側の JSON 配列部分だけ取り出す（前後の説明文・切り詰め対策）
 */
function extractOutermostJsonArray(text) {
  const s = typeof text === "string" ? text : "";
  const start = s.indexOf("[");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function extractJsonStringElements(text) {
  const out = [];
  const s = typeof text === "string" ? text : "";
  const re = /"(?:\\.|[^"\\])*"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    try {
      const val = JSON.parse(m[0]);
      if (typeof val === "string") out.push(val);
    } catch (_e) {
      // skip malformed fragment
    }
  }
  return out;
}

/**
 * Gemini 翻訳応答（JSON 配列）の解析。件数不一致は line-split に落とさず再試行可能エラーとする。
 */
function parseGeminiTranslationArray(rawText, expectedCount) {
  const expected = typeof expectedCount === "number" && expectedCount > 0 ? expectedCount : 0;
  if (expected === 0) return [];

  const cleanJson = stripModelJsonFence(rawText);
  const candidates = [cleanJson, extractOutermostJsonArray(cleanJson)].filter(Boolean);
  const uniq = [...new Set(candidates)];

  let parseError = null;
  for (const candidate of uniq) {
    try {
      const parsed = JSON.parse(candidate);
      if (!Array.isArray(parsed)) continue;
      if (parsed.length !== expected) {
        const err = new Error(`翻訳件数不一致: 入力${expected}件 出力${parsed.length}件`);
        err.isRetryable = true;
        throw err;
      }
      const out = [];
      for (let j = 0; j < expected; j++) {
        const val = parsed[j];
        if (typeof val !== "string" || !val.trim()) {
          const err = new Error(`翻訳${j + 1}件目が空または無効です`);
          err.isRetryable = true;
          throw err;
        }
        out.push(val);
      }
      return out;
    } catch (e) {
      if (e && e.message && e.message.includes("翻訳件数不一致")) throw e;
      if (e && e.message && e.message.includes("件目が空")) throw e;
      parseError = e;
    }
  }

  const fromStrings = extractJsonStringElements(cleanJson);
  if (fromStrings.length >= expected) {
    const slice = fromStrings.slice(0, expected);
    if (slice.every((v) => typeof v === "string" && v.trim())) {
      console.warn("[SouthPark-AI] Recovered translations via string-element fallback");
      return slice;
    }
  }

  const lines = cleanJson.split("\n")
    .map((l) => l.replace(/^["'\d.\-\s[\]]+/, "").replace(/["',\]]+$/, "").trim())
    .filter(Boolean);
  if (lines.length >= expected) {
    return lines.slice(0, expected);
  }

  const err = new Error(`翻訳データの解析に失敗しました: ${cleanJson.slice(0, 160)}...`);
  err.isRetryable = true;
  if (parseError) err.cause = parseError;
  throw err;
}

function blockedBatchTextsForDiag(chunkTexts, idCheck) {
  const list = Array.isArray(chunkTexts) ? chunkTexts : [];
  if (!idCheck || !idCheck.ok || !Array.isArray(idCheck.ids)) return null;
  const texts = list.map((t) => (typeof t === "string" ? t : String(t ?? "")));
  if (texts.length !== idCheck.ids.length) return null;
  return texts.slice();
}

function throwGeminiEmptyCandidateError(model, data, candidate, lineMeta, chunkTexts) {
  const safety =
    spModelSel && typeof spModelSel.summarizeGeminiGenerateContentSafety === "function"
      ? spModelSel.summarizeGeminiGenerateContentSafety(data, candidate)
      : {
          finishReason: candidate?.finishReason || null,
          promptBlockReason: null,
          safetyRatings: null
        };
  const labelReason =
    safety.finishReason ||
    safety.promptBlockReason ||
    (candidate ? "EMPTY" : "NO_CANDIDATE");
  const contentBlocked =
    spModelSel && typeof spModelSel.isGeminiContentBlockedSignal === "function"
      ? spModelSel.isGeminiContentBlockedSignal(safety.finishReason, safety.promptBlockReason)
      : labelReason === "SAFETY";
  const count = Array.isArray(chunkTexts) ? chunkTexts.length : 0;
  const idCheck = collectRequestIdsForBatch(lineMeta, count);
  const err = new Error(`Geminiから応答を取得できませんでした (理由: ${labelReason})`);
  err.attemptedModelId = model;
  err.httpSucceeded = true;
  err.httpStatus = 200;
  err.status = 200;
  err.finishReason = safety.finishReason;
  err.promptBlockReason = safety.promptBlockReason;
  err.safetyRatings = safety.safetyRatings;
  err.blockedRequestIds = idCheck.ok ? idCheck.ids : null;
  if (contentBlocked) {
    err.responseKind = "gemini_content_blocked";
    err.failureStage = "gemini_content_blocked";
    err.geminiErrorKind = "content_blocked";
    err.isRetryable = false;
    err.modelSwitchEligible = false;
    err.blockedBatchTexts = blockedBatchTextsForDiag(chunkTexts, idCheck);
  } else {
    err.responseKind = "gemini_empty_candidate";
    err.failureStage = "gemini_empty_candidate";
    err.geminiErrorKind = "empty_response";
    err.isRetryable = true;
  }
  throw err;
}

/**
 * Gemini 単体呼び出し
 */
async function executeGeminiCall(chunkTexts, apiKey, systemPrompt, modelName, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  job?.assertActive?.();
  const model = modelName || getGeminiStandardModelId();
  if (!model) throw makeNoEligibleGeminiError();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const promptText = buildTranslationPrompt(
    systemPrompt,
    chunkTexts,
    lineMeta,
    includeProfiles,
    includeRequestIds === true,
    contextPackets
  );

  const safetySettings = [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" }
  ];

  let res = await sendApiRequest(url, promptText, safetySettings, true, job?.abortSignal, job);

  if (!res.ok && res.status === 400) {
    job?.assertActive?.();
    res = await sendApiRequest(url, promptText, null, false, job?.abortSignal, job);
  }

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`(${res.status}) ${errText}`);
    err.status = res.status;
    err.httpStatus = res.status;
    err.bodyText = errText;
    err.attemptedModelId = model;
    err.httpSucceeded = false;
    err.responseKind = "gemini_http_error";
    err.failureStage = "gemini_http_error";
    if (spModelSel) {
      const headerRetryMs = res.headers && res.headers.get
        ? spModelSel.parseRetryAfterHeaderMs(res.headers.get("Retry-After"))
        : null;
      const cls = spModelSel.enrichClassificationWithRetry(
        spModelSel.classifyGeminiHttpError(res.status, errText),
        errText,
        headerRetryMs
      );
      err.geminiErrorKind = cls.kind;
      err.isRetryable = cls.isRetryable;
      err.retryAfterMs = cls.retryAfterMs;
      err.quotaRetryAt = cls.quotaRetryAt;
      if (cls.stopAllCandidates) err.stopAllCandidates = true;
    }
    throw err;
  }

  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (!candidate || !candidate.content?.parts?.[0]?.text) {
    throwGeminiEmptyCandidateError(model, data, candidate, lineMeta, chunkTexts);
  }

  const rawText = candidate.content.parts[0].text;
  const contract = getBatchResponseContract();
  const idCheck = collectRequestIdsForBatch(lineMeta, chunkTexts.length);
  if (!contract || !idCheck.ok) {
    const err = new Error(`requestId が不足しているため応答を受理できません (${idCheck.reason || "no_contract"})`);
    err.isRetryable = false;
    throw err;
  }
  const requestIds = idCheck.ids;
  const parsed = contract.parseGeminiKeyedTranslationResponse(rawText, requestIds);
  if (!parsed.ok) {
    const err = new Error(`翻訳データの解析に失敗しました (${parsed.reason || "unknown"})`);
    err.isRetryable = false;
    err.failureStage = "gemini_keyed_parse";
    err.parseReason = parsed.reason || "unknown";
    err.rowIssue = parsed.rowIssue || null;
    err.attemptedModelId = model;
    err.httpSucceeded = true;
    err.responseKind = "gemini_keyed";
    throw err;
  }
  const responseSafety =
    spModelSel && typeof spModelSel.summarizeGeminiGenerateContentSafety === "function"
      ? spModelSel.summarizeGeminiGenerateContentSafety(data, candidate)
      : {
          finishReason: candidate?.finishReason || null,
          promptBlockReason: null,
          safetyRatings: null
        };
  return { rows: parsed.rows, responseSafety };
}

function parseGeminiKeyedTranslationResponse(rawText, expectedIds) {
  const contract = getBatchResponseContract();
  if (!contract || !contract.parseGeminiKeyedTranslationResponse) {
    return { ok: false, reason: "no_contract" };
  }
  return contract.parseGeminiKeyedTranslationResponse(rawText, expectedIds);
}

async function sendApiRequest(url, promptText, safetySettings, useJsonMode, abortSignal, job) {
  const body = {
    contents: [
      {
        parts: [{ text: promptText }]
      }
    ],
    generationConfig: {
      temperature: 0.6
    }
  };

  if (useJsonMode) {
    body.generationConfig.responseMimeType = "application/json";
    body.generationConfig.responseSchema = {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          requestId: { type: "STRING" },
          text: { type: "STRING" }
        },
        required: ["requestId", "text"]
      }
    };
  }
  if (safetySettings) {
    body.safetySettings = safetySettings;
  }

  const fetchOpts = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
  if (abortSignal) {
    fetchOpts.signal = abortSignal;
  }
  // 全タブ共通の送信間隔ゲート（実HTTP送信直前）。チャンク分割・再試行・
  // モデル切替・複数タブの同時要求をまとめて制限する。
  // ゲート内で判定→枠確保を直列化し、送信枠の二重取得を防ぐ。
  if (spSendPace && typeof spSendPace.awaitSendIntervalGate === "function") {
    const m = String(url).match(/models\/([^:]+):generateContent/);
    const modelId = m ? m[1] : "";
    await spSendPace.awaitSendIntervalGate(geminiSendIntervalState, geminiRuntime, modelId);
  }
  // ゲート待機後にジョブの有効性と期限を再確認（待機中に中断・期限切れの可能性）
  if (abortSignal && abortSignal.aborted) {
    const err = new Error("Aborted");
    err.isRetryable = false;
    throw err;
  }
  if (job && typeof job.assertActive === "function") {
    // 期限切れなら送信せず throw（次ジョブを妨げない）
    job.assertActive();
  }
  // 全タブ共通の通信排他（fetch 開始～応答本文取得完了まで同時実行1）。
  // 成功・失敗・中断のすべてで finally により解放する。
  const releaseLock = spSendPace && typeof spSendPace.acquireSendLock === "function"
    ? await spSendPace.acquireSendLock(geminiSendIntervalState)
    : null;
  try {
    const res = await fetch(url, fetchOpts);
    // 本文をここで読み切り、ロック解放後も呼び出し元が読めるようバッファする。
    // text() が無いモック等では json() でフォールバックする。
    let bodyText = "";
    try {
      if (typeof res.text === "function") {
        bodyText = await res.text();
      } else if (typeof res.json === "function") {
        bodyText = JSON.stringify(await res.json());
      }
    } catch (_e) {
      bodyText = "";
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => bodyText,
      json: async () => JSON.parse(bodyText)
    };
  } catch (fetchErr) {
    // fetch 途中の中断／ジョブ期限切れは、サーバーエラー(500)へ誤分類されて
    // モデル一時除外に化けるのを防ぐため、deadline exceeded に正規化して伝播させる。
    const deadlineReached =
      (abortSignal && abortSignal.aborted) ||
      (job && typeof job.deadlineAt === "number" && Date.now() >= job.deadlineAt) ||
      /Aborted|deadline exceeded/i.test((fetchErr && fetchErr.message) || "");
    if (deadlineReached) {
      const e = new Error("Translation job deadline exceeded");
      e.isRetryable = false;
      e.failureStage = "job_deadline";
      throw e;
    }
    throw fetchErr;
  } finally {
    if (typeof releaseLock === "function") releaseLock();
  }
}

/**
 * DeepL API による翻訳
 */
async function translateWithDeepL(texts, apiKey, apiType, targetLang = "JA", job = null) {
  if (!spDeepL) throw new Error("DeepL クライアントが利用できません。");

  const CHUNK_SIZE = 50;
  const results = [];

  for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
    job?.assertActive?.();
    const chunk = texts.slice(i, i + CHUNK_SIZE);
    const req = spDeepL.buildDeepLTranslateRequest(apiKey, apiType, chunk, targetLang);
    const fetchOpts = {
      method: req.method,
      headers: req.headers,
      body: req.body
    };
    if (job?.abortSignal) fetchOpts.signal = job.abortSignal;
    const res = await fetch(req.url, fetchOpts);
    if (!res.ok) {
      let detail = null;
      try {
        detail = await res.json();
      } catch (_e) {
        detail = null;
      }
      throw spDeepL.createDeepLHttpError(res.status, detail);
    }

    const data = await res.json();
    const translatedList = (data.translations || []).map((t) => t.text);
    if (translatedList.length !== req.textCount) {
      const err = new Error(
        `DeepL応答件数不一致: 送信 ${req.textCount} 件、受信 ${translatedList.length} 件`
      );
      err.isRetryable = true;
      throw err;
    }
    for (let j = 0; j < translatedList.length; j++) {
      const row = translatedList[j];
      if (typeof row !== "string" || !row.trim()) {
        const err = new Error(`DeepL応答 ${j + 1} 件目が空または無効です。`);
        err.isRetryable = true;
        throw err;
      }
    }
    results.push(...translatedList);
  }

  return results;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    classifyError,
    collectRequestIdsForBatch,
    geminiSendIntervalState,
    sendApiRequest,
    buildBatchErrorResponse,
    getBatchDedupeKey,
    getGeminiStandardModelId,
    getGeminiModelStatusSnapshot,
    resolveBatchModelName,
    executeGeminiCallWithFixedModel,
    executeGeminiCallWithAdaptiveModel,
    spgtCaptureSubtitleGap,
    spgtPruneStaleBuckets,
    spgtTrimDiagLogs,
    buildSlimCapturePayload,
    parseCacheKeyShape,
    classifyLineKeyVariants,
    measureTextUnits,
    executeGeminiCallWithSmartFallback,
    ensureGeminiActiveFromList,
    prepareGeminiTranslationGate,
    reconcileGeminiRuntimeForApiKey,
    makeNoEligibleGeminiError,
    makeModelsCoolingError,
    evaluateModelsCooling,
    fetchAvailableGeminiModels,
    geminiRuntime,
    setGeminiRuntimeForTests(next) {
      if (!next || typeof next !== "object") return;
      geminiRuntime = spModelSel ? spModelSel.createGeminiModelRuntime(next) : next;
      if (typeof module !== "undefined" && module.exports) {
        module.exports.geminiRuntime = geminiRuntime;
      }
    },
    inFlightRequests,
    MAX_IN_FLIGHT_CACHE,
    createTranslationJobControl,
    parseGeminiTranslationArray,
    parseGeminiKeyedTranslationResponse,
    stripModelJsonFence,
    extractOutermostJsonArray,
    handleTranslateBatch,
    recoverGeminiChunkAfterContentBlock,
    handleTestApiKey,
    translateWithDeepL,
    speechProfileApplies,
    resolveSpeechProfile,
    alignLineMeta,
    formatSpeechProfileGuide,
    lineEligibleForProfileGuide,
    collectSpeakersForProfileGuide,
    formatSpeechDirectiveBlock,
    buildTranslationPrompt,
    formatContextReferenceBlock,
    formatSimpleLineIdBlock,
    SIMPLE_TRANSLATION_DIRECTIVE,
    KOTERA_SUBTITLE_STYLE,
    FICTION_SUBTITLE_TRANSLATION_PREAMBLE,
    KOTERA_PURPOSE,
    KOTERA_ACCURACY,
    KOTERA_CHARACTER_VOICE,
    KOTERA_OUTPUT_NOTE,
    UNKNOWN_SPEAKER_RULES,
    SLANG_TRANSLATION_NOTE,
    VOCAL_STAGE_TRANSLATION_NOTE,
    CONTEXT_REFERENCE_TRANSLATION_NOTE,
    NEUTRAL_LINE_NOTE,
    MULTI_SPEAKER_LINE_NOTE,
    PROPER_NOUN_GLOSSARY,
    SpCharacterNameGlossary: nameGlossaryApi
  };
}
