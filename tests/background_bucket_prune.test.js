/**
 * 桶の整理（spgtPruneStaleBuckets）の検証。
 * 実測 2026-11-28: multiBucketCues=456（うち別エピソード同一 cueId の見かけ衝突を含む）。
 * 整理は destructive なので、dry-run 既定・訳文一致のみ・primary 非接触をテストで固定する。
 */
const assert = require("assert");

const SEP = "\x1e";
const store = {};
const writes = { set: 0, remove: 0, removedKeys: [], setKeys: [] };

global.chrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    sendMessage: async () => ({})
  },
  storage: {
    local: {
      get: async (key) => {
        if (key === null || key === undefined) return JSON.parse(JSON.stringify(store));
        if (typeof key === "string") return { [key]: store[key] };
        const out = {};
        for (const k of [].concat(key)) out[k] = store[k];
        return out;
      },
      set: async (obj) => {
        writes.set++;
        for (const k of Object.keys(obj)) {
          writes.setKeys.push(k);
          store[k] = obj[k];
        }
      },
      remove: async (keys) => {
        writes.remove++;
        for (const k of [].concat(keys)) {
          writes.removedKeys.push(k);
          delete store[k];
        }
      },
      getBytesInUse: async () => JSON.stringify(store).length
    },
    onChanged: { addListener: () => {} }
  }
};

const bg = require("../background.js");
const prune = bg.spgtPruneStaleBuckets;

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

const MODEL_A = "gemini-flash-lite-latest";
const MODEL_B = "gemini-3.1-flash-lite";

function keyFor(path, model, ctx, style) {
  return "sp_cache_r11_" + encodeURIComponent(path) + "_gemini_" + encodeURIComponent(model) +
    "_" + (style || "kotera") + "_" + (ctx || "ctx0");
}
function payloadFor(model, rows) {
  const lines = {};
  for (const [id, trans] of rows) {
    lines["cue" + SEP + id + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0"] = { trans };
  }
  return { __format: "cue_v2", __revision: 11, __engine: "gemini", __model: model, lines };
}
function resetStore(defs) {
  Object.keys(store).forEach((k) => delete store[k]);
  writes.set = 0;
  writes.remove = 0;
  writes.removedKeys = [];
  writes.setKeys = [];
  for (const [k, v] of defs) store[k] = v;
  store.sp_diag = true;
}
const lineKey = (id) => "cue" + SEP + id + SEP + "10" + SEP + "12" + SEP + "" + SEP + "0";

(async () => {
  console.log("=== bucket prune (dry-run default) ===\n");

  await test("0. export が存在する", () => {
    assert.strictEqual(typeof prune, "function", "spgtPruneStaleBuckets が export に無い");
  });

  await test("1. dry-run では一切書き込まない（同一訳のみ除去候補）", async () => {
    const kA = keyFor("/ep/p1", MODEL_A);
    const kB = keyFor("/ep/p1", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"], ["s3", "訳三"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ liveModel: MODEL_A });
    assert.strictEqual(r.applied, false);
    assert.strictEqual(writes.set, 0, "dry-run で set が呼ばれた");
    assert.strictEqual(writes.remove, 0, "dry-run で remove が呼ばれた");
    assert.strictEqual(r.prunableEntries, 2, "prunable=" + r.prunableEntries);
    assert.strictEqual(r.emptiedBuckets, 1, "空になる桶の数不正");
    assert.strictEqual(r.variantKeptEntries, 0);
    assert.strictEqual(r.groups[0].primaryModel, MODEL_A);
    assert.strictEqual(r.groups[0].stale[0].model, MODEL_B);
    assert.strictEqual(r.groups[0].stale[0].becomesEmpty, true);
    assert.ok(store[kB], "dry-run で桶が消えている");
    assert.ok(r.notes.some((n) => String(n).indexOf("dry-run") >= 0), JSON.stringify(r.notes));
    assert.ok(r.notes.some((n) => String(n).indexOf("apply: true") >= 0), JSON.stringify(r.notes));
  });

  await test("2. apply:true でも「訳が違う行」は消さない（primary は不変）", async () => {
    const kA = keyFor("/ep/p2", MODEL_A);
    const kB = keyFor("/ep/p2", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"], ["s3", "訳三"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "別モデルの言い回し"], ["s4", "固有の行"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.applied, true);
    assert.strictEqual(r.prunableEntries, 1, "同一訳は 1 行だけ");
    assert.strictEqual(r.variantKeptEntries, 2, "別訳＋固有行の保持数不正");
    assert.strictEqual(writes.remove, 0, "残る行がある桶を消した");
    assert.deepStrictEqual(writes.setKeys, [kB], "書き換え対象不正");
    const keptB = store[kB].lines;
    assert.ok(!keptB[lineKey("s1")], "同一訳が残っている（除去されていない）");
    assert.strictEqual(keptB[lineKey("s2")].trans, "別モデルの言い回し", "別訳を消した");
    assert.strictEqual(keptB[lineKey("s4")].trans, "固有の行", "固有行を消した");
    assert.strictEqual(Object.keys(store[kA].lines).length, 3, "primary 桶が変更された");
  });

  await test("3. 全行が同一訳の桶はキーごと削除される", async () => {
    const kA = keyFor("/ep/p3", MODEL_A);
    const kB = keyFor("/ep/p3", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.emptiedBuckets, 1);
    assert.deepStrictEqual(r.removedKeys, [kB]);
    assert.strictEqual(store[kB], undefined, "桶が消えていない");
    assert.strictEqual(Object.keys(store[kA].lines).length, 2, "primary の訳が減った");
  });

  await test("4. liveModel 指定が無ければ持行数の多い桶が primary", async () => {
    const kA = keyFor("/ep/p4", MODEL_A);
    const kB = keyFor("/ep/p4", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ liveModel: "not-in-store" });
    assert.strictEqual(r.groups[0].primaryModel, MODEL_B, "多い方が primary でない");
    assert.strictEqual(r.groups[0].primaryIsLive, false);
    assert.strictEqual(r.prunableEntries, 1);
  });
  await test("5. ctx が違う桶は別グループ（クロス整理しない）", async () => {
    const kA0 = keyFor("/ep/p5", MODEL_A, "ctx0");
    const kB1 = keyFor("/ep/p5", MODEL_B, "ctx1");
    resetStore([
      [kA0, payloadFor(MODEL_A, [["s1", "訳一"]])],
      [kB1, payloadFor(MODEL_B, [["s1", "訳一"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.groupsInMulti, 0, "ctx 違いを同一グループにした");
    assert.strictEqual(r.prunableEntries, 0);
    assert.strictEqual(writes.set + writes.remove, 0, "ctx 違いへ書き込んだ");
    assert.ok(store[kB1], "ctx1 桶が消えた");
  });

  await test("6. style が違えば別グループ / legacy・非 cue_v2 は対象外", async () => {
    const kA = keyFor("/ep/p6", MODEL_A, "ctx0", "kotera");
    const kS = keyFor("/ep/p6", MODEL_B, "ctx0", "simple");
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"]])],
      [kS, payloadFor(MODEL_B, [["s1", "訳一"]])],
      ["sp_cache_old_key", { lines: { "x": { trans: "訳" } } }],
      [keyFor("/ep/p6", MODEL_B, "ctx0", "kotera") + "_bad", payloadFor(MODEL_B, [["s1", "訳一"]])]
    ]);
    store["sp_cache_r11_" + encodeURIComponent("/ep/p6") + "_gemini_" + encodeURIComponent("no_format_model") + "_kotera_ctx0"] = {
      __model: "no_format_model", note: "cue_v2 以外の旧形式"
    };
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.groupsInMulti, 0, "style 違いを同一グループにした");
    assert.strictEqual(writes.set + writes.remove, 0, "legacy/旧形式へ書き込んだ");
    assert.ok(store["sp_cache_old_key"], "legacy キーを消した");
  });

  await test("7. 桶が 1 つしかなければ整理対象ゼロ", async () => {
    const kA = keyFor("/ep/p7", MODEL_A);
    resetStore([[kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])]]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.scannedBuckets, 1);
    assert.strictEqual(r.groupsInMulti, 0);
    assert.strictEqual(r.prunableEntries, 0);
    assert.ok(r.notes.some((n) => String(n).indexOf("dry-run") < 0 && String(n).indexOf("除去候補 0 行") >= 0), JSON.stringify(r.notes));
  });

  await test("8. 桶が無ければ「整理不要」で即 return", async () => {
    resetStore([]);
    const r = await prune({ apply: true });
    assert.strictEqual(r.scannedBuckets, 0);
    assert.ok(r.notes.some((n) => String(n).indexOf("整理不要") >= 0), JSON.stringify(r.notes));
    assert.strictEqual(writes.set + writes.remove, 0);
  });

  await test("9. 見かけ衝突（別エピソード同一 cueId）は整理しない", async () => {
    const k1 = keyFor("/ep/p9a", MODEL_A);
    const k2 = keyFor("/ep/p9b", MODEL_B);
    resetStore([
      [k1, payloadFor(MODEL_A, [["s1", "訳一"]])],
      [k2, payloadFor(MODEL_B, [["s1", "訳一"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.groupsInMulti, 0, "別エピソードを同一グループにした");
    assert.strictEqual(writes.set + writes.remove, 0, "別エピソードの訳を消した");
  });

  await test("10. primary 判定はキー側モデルを使う（payload.__model が書き換わっていても）", async () => {
    const kB1 = keyFor("/ep/p10", MODEL_A); // キーは MODEL_A だが payload は MODEL_B に書き換わった状態
    const kB2 = keyFor("/ep/p10", MODEL_B);
    resetStore([
      [kB1, payloadFor(MODEL_B, [["s1", "訳一"]])],
      [kB2, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.groups[0].primaryModel, MODEL_A, "キー側モデルで primary を選んでいない");
    assert.strictEqual(r.groups[0].primaryIsLive, true);
    assert.strictEqual(r.groups[0].stale.length, 1);
    assert.strictEqual(r.groups[0].stale[0].model, MODEL_B);
    assert.strictEqual(r.groups[0].stale[0].modelMismatch, false, "stale 側が不一致扱いになっている");
    assert.strictEqual(r.prunableEntries, 1, "同一訳の除去数不正");
    assert.strictEqual(r.variantKeptEntries, 1, "固有行の保持数不正");
    assert.strictEqual(r.modelMismatchBuckets, 1, "不一致を検出していない");
    assert.deepStrictEqual(r.rewrittenKeys, [kB2]);
    assert.strictEqual(store[kB1].lines[lineKey("s1")].trans, "訳一", "primary が変更された");
    assert.ok(!store[kB2].lines[lineKey("s1")], "s1 が除去されていない");
    assert.strictEqual(store[kB2].lines[lineKey("s2")].trans, "訳二");
  });


  await test("11. 冪等性: 適用後に再実行すると除去候補ゼロ・書き込みゼロ", async () => {
    const kA = keyFor("/ep/p11", MODEL_A);
    const kB = keyFor("/ep/p11", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"], ["s3", "訳三"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"], ["s4", "固有訳"]])]
    ]);
    const first = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(first.prunableEntries, 2, "1回目の除去数不正: " + first.prunableEntries);
    assert.deepStrictEqual(first.rewrittenKeys, [kB]);
    assert.strictEqual(first.removedKeys.length, 0);

    writes.set = 0;
    writes.remove = 0;
    writes.setKeys = [];
    writes.removedKeys = [];
    const second = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(second.prunableEntries, 0, "冪等でなく 2 回目で " + second.prunableEntries + " 件消す");
    assert.strictEqual(second.rewrittenKeys.length, 0, "2回目で書き換えた");
    assert.strictEqual(second.removedKeys.length, 0, "2回目で削除した");
    assert.strictEqual(writes.set + writes.remove, 0, "2回目で storage を触った");
    // 固有訳と primary は不変
    assert.strictEqual(store[kB].lines[lineKey("s4")].trans, "固有訳");
    assert.strictEqual(Object.keys(store[kA].lines).length, 3);
  });

  await test("12. primary(live) 桶は常に不変で、消した訳は primary に残る", async () => {
    const kA = keyFor("/ep/p12", MODEL_A);
    const kB = keyFor("/ep/p12", MODEL_B);
    const kC = keyFor("/ep/p12", "gemini-2.5-flash-lite");
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s5", "B固有"]])],
      [kC, payloadFor("gemini-2.5-flash-lite", [["s2", "訳二"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.prunableEntries, 2, "除去数=" + r.prunableEntries);
    assert.strictEqual(r.removedKeys.length, 1, "空になった桶を消していない: " + JSON.stringify(r.removedKeys));
    assert.deepStrictEqual(r.removedKeys, [kC]);
    assert.strictEqual(store[kC], undefined, "kC が消えていない");
    assert.strictEqual(r.rewrittenKeys.length, 1);
    assert.ok(r.rewrittenKeys.indexOf(kA) < 0, "primary(live) を書き換えた");
    assert.strictEqual(store[kA].lines[lineKey("s1")].trans, "訳一");
    assert.strictEqual(store[kA].lines[lineKey("s2")].trans, "訳二");
    // 削除した各行の訳文は primary に必ず存在（＝情報の種類は失わない）
    assert.strictEqual(store[kB].lines[lineKey("s1")], undefined);
    assert.strictEqual(store[kB].lines[lineKey("s5")].trans, "B固有");
    assert.strictEqual(r.variantKeptEntries >= 1, true, "variant を数えていない");
  });

  await test("13. 訳が全て違う桶は apply:true でも一切触れない", async () => {
    const kA = keyFor("/ep/p13", MODEL_A);
    const kB = keyFor("/ep/p13", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "Bの言い回し"], ["s2", "別の訳"]])]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.prunableEntries, 0, "訳が違う行を除去対象にした");
    assert.strictEqual(r.emptiedBuckets, 0);
    assert.strictEqual(writes.set + writes.remove, 0, "書き込んだ");
    assert.strictEqual(Object.keys(store[kB].lines).length, 2);
    assert.ok(r.notes.some((n) => String(n).indexOf("除去候補ゼロ") >= 0), JSON.stringify(r.notes));
  });

  await test("14. prunableBytes は UTF-8 バイト基準（capture と同じ単位）", async () => {
    const kA = keyFor("/ep/p14", MODEL_A);
    const kB = keyFor("/ep/p14", MODEL_B);
    // 日本語訳（1字=UTF-8 3バイト）なら chars 基準より大きくないといけない
    const jp = (n) => "日本語の字幕訳文その" + n;
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", jp(1)], ["s2", jp(2)]])],
      [kB, payloadFor(MODEL_B, [["s1", jp(1)], ["s2", jp(2)]])]
    ]);
    const r = await prune({ liveModel: MODEL_A });
    assert.strictEqual(r.prunableEntries, 2);
    assert.ok(r.prunableBytes > 0, "bytes が無い");
    assert.strictEqual(r.prunableBytesUnit, "utf8", "単位が宣言されていない");
    const SEP2 = "\x1e";
    const oneKey = ["cue", "s1", "10", "12", "", "0"].join(SEP2);
    const charsPerRow = oneKey.length + JSON.stringify({ trans: jp(1) }).length;
    assert.ok(
      r.prunableBytes > charsPerRow * 2,
      "UTF-8 基準になっていない: bytes=" + r.prunableBytes + " chars/行=" + charsPerRow
    );
  });



  // ===== 独立レビュー（2026-11-28）で開いた F1/F2/Q2 を固定するテスト =====

  function payloadRaw(model, entries) {
    const lines = {};
    for (const [id, row] of entries) lines[lineKey(id)] = row;
    return { __format: "cue_v2", __revision: 11, __engine: "gemini", __model: model, lines };
  }

  await test("15. F2: live 不明（liveModel:''）なら apply:true でも一切書き込まない", async () => {
    const kA = keyFor("/ep/p15", MODEL_A);
    const kB = keyFor("/ep/p15", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ apply: true, liveModel: "" });
    assert.strictEqual(r.applied, false, "live 不明で apply が効いている");
    assert.strictEqual(r.liveSource, "unknown", "liveSource が unknown でない: " + r.liveSource);
    assert.strictEqual(r.liveModelUsed, null, "liveModelUsed が null でない");
    assert.strictEqual(r.prunableEntries, 2, "提案自体は出るはず");
    assert.strictEqual(writes.set + writes.remove, 0, "live 不明で storage を触った");
    assert.ok(store[kB], "live 不明で桶が消えた");
    assert.ok(
      r.notes.some((n) => String(n).indexOf("live 桶を特定できない") >= 0),
      JSON.stringify(r.notes)
    );
  });

  await test("16. F2: liveCacheKeys の桶は primary でなくても絶対に触らない", async () => {
    const kA = keyFor("/ep/p16", MODEL_A);
    const kB = keyFor("/ep/p16", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"], ["s3", "訳三"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    const r = await prune({ apply: true, liveCacheKeys: [kA, kB] });
    assert.strictEqual(r.liveSource, "liveCacheKeys");
    assert.strictEqual(r.groups.length, 0, "live 桶をグループに含めた: " + JSON.stringify(r.groups));
    assert.strictEqual(r.prunableEntries, 0, "live 同士を整理した: " + r.prunableEntries);
    assert.strictEqual(writes.set + writes.remove, 0, "live 桶へ書き込んだ");
    assert.ok(store[kB], "live 桶が消えた");

    // 対照: kB を live から外すと kB 側が整理される
    const r2 = await prune({ apply: true, liveCacheKeys: [kA] });
    assert.strictEqual(r2.groups[0].primaryIsLive, true, "live が primary でない");
    assert.strictEqual(r2.prunableEntries, 2, "非 live 桶が整理されていない: " + r2.prunableEntries);
    assert.strictEqual(store[kB], undefined, "非 live 桶が消えない");
  });

  await test("17. Q2: 訳が同一でも orig（原文）が違う行は除去しない", async () => {
    const kA = keyFor("/ep/p17", MODEL_A);
    const kB = keyFor("/ep/p17", MODEL_B);
    resetStore([
      [
        kA,
        payloadRaw(MODEL_A, [
          ["s1", { trans: "同じ訳", orig: "Hello there" }],
          ["s2", { trans: "同じ訳2", orig: "General" }]
        ])
      ],
      [
        kB,
        payloadRaw(MODEL_B, [
          ["s1", { trans: "同じ訳", orig: "Hello, there!" }],
          ["s2", { trans: "同じ訳2", orig: "General" }]
        ])
      ]
    ]);
    const r = await prune({ apply: true, liveModel: MODEL_A });
    assert.strictEqual(r.prunableEntries, 1, "orig 違いを除去対象にした: " + r.prunableEntries);
    assert.strictEqual(r.variantKeptEntries, 1, "orig 違いが variant に計上されていない");
    assert.strictEqual(store[kB].lines[lineKey("s1")].orig, "Hello, there!", "orig 違いの行が消えた");
    assert.strictEqual(store[kB].lines[lineKey("s2")], undefined, "同一行が除去されていない");
  });

  await test("18. F1: apply 中に対側が保存した行は消えない（lost-update 防止）", async () => {
    const kA = keyFor("/ep/p18", MODEL_A);
    const kB = keyFor("/ep/p18", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    /** 走査後・書き込み直前に、対側が kB へ「新行 s9」を追加し s2 の訳を上書きした想定 */
    const origGet = global.chrome.storage.local.get;
    global.chrome.storage.local.get = async (key) => {
      const base = await origGet(key);
      if (key === kB && base && base[kB]) {
        const tampered = JSON.parse(JSON.stringify(base[kB]));
        tampered.lines[lineKey("s9")] = { trans: "対側が保存した新しい訳" };
        tampered.lines[lineKey("s2")] = { trans: "対側が書き換えた言い回し" };
        return { [kB]: tampered };
      }
      return base;
    };
    let r;
    try {
      r = await prune({ apply: true, liveModel: MODEL_A });
    } finally {
      global.chrome.storage.local.get = origGet;
    }
    assert.strictEqual(r.raceAdjusted, 1, "書き換わった行を拾えていない: " + r.raceAdjusted);
    assert.strictEqual(r.appliedEntries, 1, "実適用数が不正: " + r.appliedEntries);
    assert.strictEqual(r.rewrittenKeys.length, 1, "set で残すべきなのに削除扱い");
    assert.strictEqual(r.removedKeys.length, 0, "対側の新行ごと桶を削除した");
    const after = store[kB].lines;
    assert.strictEqual(after[lineKey("s9")].trans, "対側が保存した新しい訳", "新行が消えた（lost-update）");
    assert.strictEqual(after[lineKey("s2")].trans, "対側が書き換えた言い回し", "上書き後の訳が消えた");
    assert.strictEqual(after[lineKey("s1")], undefined, "同一訳が除去されていない");
    assert.ok(
      r.notes.some((n) => String(n).indexOf("再読込みで取りやめ 1 行") >= 0),
      JSON.stringify(r.notes)
    );
  });

  await test("19. F1: apply 中に桶が消えていたら再作成しない", async () => {
    const kA = keyFor("/ep/p19", MODEL_A);
    const kB = keyFor("/ep/p19", MODEL_B);
    resetStore([
      [kA, payloadFor(MODEL_A, [["s1", "訳一"], ["s2", "訳二"]])],
      [kB, payloadFor(MODEL_B, [["s1", "訳一"], ["s2", "訳二"]])]
    ]);
    /** 走査後に kB が消えた（＝他で削除された）状態を再現 */
    const origGet = global.chrome.storage.local.get;
    global.chrome.storage.local.get = async (key) => {
      const base = await origGet(key);
      if (key === kB) {
        delete store[kB];
        return {};
      }
      return base;
    };
    let r;
    try {
      r = await prune({ apply: true, liveModel: MODEL_A });
    } finally {
      global.chrome.storage.local.get = origGet;
    }
    assert.strictEqual(r.skippedVanished, 1, "消えた桶を検知していない: " + r.skippedVanished);
    assert.strictEqual(r.rewrittenKeys.length, 0, "消えた桶を書き戻した");
    assert.strictEqual(store[kB], undefined, "消えた桶を再作成した");
    assert.strictEqual(writes.set, 0, "set が呼ばれた");
    assert.ok(
      r.notes.some((n) => String(n).indexOf("skipped(vanished)") >= 0),
      JSON.stringify(r.notes)
    );
  });


  console.log(`\n${passed} tests passed.`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

