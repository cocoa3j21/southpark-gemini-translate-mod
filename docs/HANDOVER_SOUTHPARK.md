# SOUTH PARK 字幕翻訳 MOD — 引き継ぎ（HANDOVER）

> **対象**: `D:/Workspace/browser/chromium_crx/southpark-gemini-translate-mod`
> **最終更新**: 2026-11-30 / **HEAD `e66cbbb`**（`origin/main` と一致・push 済み）/ ブランチ `main`
> **書式**: 他プロジェクトの HANDOVER（`# 完了タスク` / `# 進行中タスク` の箇条書き）に合わせ、現状数値・保留・次の一手を 1 枚に集約。
> **記録の正本**: 実測ログは `local-analysis/CAPTURE_SUBTITLE_GAP.md`（**git 管理外**・`.gitignore:36`）、設計は `local-analysis/CTXFP_REUSE_DESIGN.md`。

## 1. 現在の状態（2026-11-30 実測）

| 項目 | 値 | 備考 |
|---|---|---|
| 拡張の版 / リビジョン | `TRANSLATION_REVISION = 11` | 辞書追加では上げない契約（テスト #10 で固定） |
| ストレージ使用率 | **77.0%**（部分 E1 適用後・2026-11-30）／`saveFailures 0` | 93.7% → prune 858 行＋trim 74 KiB → 90.0% → 非保護 5 話の alias **2,378 件 / 1,468 KiB** 削除で **77.0%**。**恒久策は E2**（alias 636 B/件の軽量化） |
| 桶（bucket）数 | **18**（27 → 18。見終わった 4 話の 9 桶を削除） | 保護対象: `uvp08l=3` / `1nq9xv=2` / `iccjhj=6` |
| キャッシュ総 cueId | 3,832〜3,833 | 削除 850 行で cueId は −332（他話と重複していた分） |
| キャラ名辞書 | adopted **33 件** / candidate **1 件**（`mr_slave`） | プロンプト行 65 行。実在人物は固定しない |
| 自動テスト | **80 ファイル / 771 ケース / failing 0** | `node D:/Workspace/scratch/run_all_tests.js`（E2 の 15 本を追加） |
| 稼働モデル | active `gemini-3.5-flash-lite` ↔ `gemini-flash-lite-latest` | `unavailable: gemini-2.5-flash-lite` / `excludedStale: gemini-3.8-flash-lite-tts` |
| 送信レート | `minuteCap 5`（実測 4 使用） | 律速は「キュー残積」＝同時数 1 か 1 件あたりレイテンシ |
| 未描画（triage） | `D_保存済みで未描画: 4` / `stuck: 1` | うち 3 件は `key_match`＋`isLive` ＝**描画側（窓外）**で実害なし |

## 2. 完了タスク（新しい順）

- **2026-11-30: `1e8963e` を push**（N1 第2弾 Dr. Mephisto 採用）。`7115210..1e8963e` / `ls-remote` 一致 / ahead 0・behind 0。
- **2026-11-30: `7115210` を push**（`fix: cache 保存失敗の catch で key/merged が未定義になる ReferenceError を修正`）。`965b1a6..7115210`。
- **2026-11-30: N1 第2弾（辞書・裏取り 4 名 → 採用 1 名）**
  - `Dr. Mephisto → メフィスト博士`（Wikipedia JA L381「メフィスト博士（Dr. Alphonse Mephisto）」）を added。
  - **見送り**: Scuzzlebutt（raw 0 行）／Gregory（raw 0 行）／Mecha-Streisand（実在人物 バーブラ・ストライサンド由来＝テスト #9 が禁止）。
  - テスト #13 追加（`Mephesto` 非キー化・見送り 3 名の非混入・candidate 不変）。78/756 failing 0。
- **2026-11-30: B 案（見終わった 4 話の 9 桶削除）を実機確認**
  - `bucketCount 27 → 18`、`l23dim`/`zm98ei`/`2rl3z6`/`5nhida` = **0 桶**、保護対象は不変、`orphans 0` / `saveFailures 0`。
  - 容量 **89.9% → 85.8%**（その後 diag 増で 86.2%）。削除した 9 桶は pre3 backup（`Y:\_backup_spgt_buckets\20261130\` と `local-analysis/`・SHA256 一致）から**復元可能**。
- **2026-11-30: `spgtPruneStaleBuckets` を apply**（`applied=true` / **1,353 行** / `raceAdjusted 0` / `rewritten 3` / `removed 1`）
  - 検証: `rd6zxu` 1 桶化／`1nq9xv` 932→152／`iccjhj` 175→174・162→161／`uvp08l` 無傷。
- **2026-11-30: `keyDiffLimit:20` の実測で C 案の適用範囲を確定**
  - `causeCounts {key_match:3, ctxfp_only:1}` / `followingCounts {equal:3, none:1}` / `missingBaseAlias 0` / `priorOverlaps [1,1,1,0.5]`。
  - **C 案は対象 0 件**（following が一致しないためゲート 4 で落ちる）、**A 案（双方向化）でも救えない**（部分列一致が必要）。
- **2026-11-30: E2（alias 軽量化）＋ alias 自動整理を実装**
  - `cacheBaseAlias: "slim"`（既定 `full`）で alias を `{t,c,s,m,a}` に軽量化。`a` は ctxfp の 40bit ハッシュ（`ctxph1:`）
  - **実測 586 → 295 B/件（−49.7%）**。読みは旧形式（`trans`/`aliasOfFp`）と両対応＝**移行不要**
  - `cacheAliasAutoGc: true`（既定 on）＝保存成功直後に `usedPct ≥ 85%` なら**再生中の話を除く**見終わり話の alias を最大 3 話/2MB 自動整理（80% で停止・例外は保存を壊さない）
  - テスト **+15 本**（`content_alias_slim.test.js` 10 / `content_alias_auto_gc.test.js` 5）→ 全回帰 **80 ファイル / 771 ケース / failing 0**
- **2026-11-30: 容量 90% 超過を解消（93.7% → 77.0%）**
  - P0 実測：alias **4,542 件 / 2,823 KiB（29%）**＝増加の主因。`usedPctIfRemoved 66.2%`
  - `spgtPruneStaleBuckets({apply:true})` = **858 行**（`raceAdjusted 0` / `removedKeys 0`）→ 93.7% → 90.0%
  - `spgtTrimDiagLogs({apply:true, dropCapture:true})` = 719 → 600 件 / **74 KiB** 解放
  - **部分 E1**（非保護 5 話 `gid3ua/2znij2/yf32xo/me0b40/rd6zxu` の alias のみ削除）＝**2,378 件 / 1,468 KiB** → **77.0%**
  - 再生中の `aba4sz` は `location.pathname` から**自動保護**（訳を保持）。`saveFailures 0` / `stuck 0` / `orphans 0`
- **2026-11-30: リロード後の再 capture で収束を確認（容量 90% 超過の件は完結）**
  - `triage {}` / `stuck 0` / `saveFailures 0` / `keyDiff.targeted 0`、`usedPct 79.1%`
  - **`batch-accept` ステージが初観測**（`contentStagesMissing: []`）。§73 の D 層 10 件は**旧 content.js の診断形式差**で実欠落ではなかったと確定
  - NOTES も「**この採取では字幕は最終的に全て付いています**」と明言
- **2026-11-29: N1 第1弾**（`965b1a6`）＝ `Terrance → テレンス` / `Phillip → フィリップ` / `Satan → サタン` / コンビ名を採用。
- **2026-11-29: P1 / F3**（待機時間の整理・診断フィルタ）＝ push 済み。

## 3. 進行中・保留事項

| # | 項目 | 状態 | 再開条件・注意 |
|---|---|---|---|
| 1 | **D: ctxfp 部分列一致の設計** | **設計完了**（`local-analysis/CTXFP_SUBSEQUENCE_DESIGN.md`・165 行）／**実装は条件付き見送り推奨** | 実測頻度 1 件/55,765 秒。`ctxfp_only` が「同一話 2 件以上」or「1 再生 3 件以上」で着手。着手時も**フラグ既定 off**・`subseqReuse` 計測・`REVISION` 据え置き |
| 2 | **E: alias 廃止の設計** | **E2 は実装完了**（`cacheBaseAlias: "slim"` で有効・**既定 `full`**） | E2 実測 **586 → 295 B（−49.7%）**。自動整理（`cacheAliasAutoGc`）も実装済み。**E1 全面廃止は不要** |
| 3 | **`Terrance Mephesto → タランス・メフィスト`** | **保留（ユーザー判断）** | 既存 `Terrance → テレンス` と衝突。長い形での追加は別サイクル。現状は未対処＝誤訳リスクを許容 |
| 4 | **`bucketOrphans` / `inActiveBucket` の path 対応** | 保留（別差分） | 現状は桶キー由来の表示で、path 解決は未対応 |
| 5 | **`D_保存済みで未描画` の残 1 件**（`ctxfp_only` / cueId `9723328878…`） | **容認** | 窓スライド型。C 案でも A 案でも救えない。再翻訳で自然回復するため欠落として容認 |
| 6 | **`stuck 1`**（cueId `213148004097…`） | 実害なし判定 | `key_match`＋`isLive=true`＝見ていない話の窓外。描画側の問題 |
| 7 | **辞書の未採用候補** | データ待ち | Scuzzlebutt / Gregory / Mecha-Streisand / Heidi は出典で表記を確認できないため未採用のまま |

## 4. 次の一手（優先順）

1. **C は push 済み**（`6f1aa84`・`origin/main` 一致）。本ファイルの更新分は**次の push 指示**で送る。
2. **D は設計完了**（`CTXFP_SUBSEQUENCE_DESIGN.md`）。**実装は条件付き見送り**＝`ctxfp_only` の週次観測が前提。
3. **E は設計完了**（`CACHE_ALIAS_ABOLITION_DESIGN.md`）。**実施するなら E2（軽量化）を D とセット**で。**E1 は D を捨てる判断とセット**でのみ。
4. **D/E の実施判断は「容量が 90% 超で prune しても戻らない」とき**。現状 86.2% は安全圏のため急がない。
5. **容量**: 86.2%。**90% 超で `spgtPruneStaleBuckets`（dry-run → apply）を再判断**。
6. **辞書の追加裏取り**: 出典（Wikipedia JA / Fandom ja）で表記が確認できたものだけ adopted。

## 5. 運用（ブラウザコンソール・拡張のサービスワーカー）

```js
// ① 現状採取（KEYDIFF の原因分類・桶一覧・容量）
const r = await spgtCaptureSubtitleGap({ keyDiffLimit: 20 });
console.log(r.storageBytesInUse, r.cacheBuckets.length, r.keyDiffSummary.causeCounts);

// ② 桶の prune（必ず dry-run → apply。applied=false / wantApply が dry-run）
const dry = await spgtPruneStaleBuckets();                 // prunableEntries / prunableBytes を確認
const applied = await spgtPruneStaleBuckets({ apply: true, liveCacheKeys: [ /* 現行セッションの桶キー */ ] });
console.log(dry.prunableEntries, applied.appliedEntries, applied.raceAdjusted);

// ③ 見終わった話の桶を消す（ガード付き。EXCLUDE に保護対象を必ず入れる）
const all = await chrome.storage.local.get(null);
const TARGETS = ["%2Fepisodes%2Fl23dim%2F", "%2Fepisodes%2Fzm98ei%2F"];
const EXCLUDE = ["%2Fepisodes%2Fuvp08l%2F", "%2Fepisodes%2F1nq9xv%2F", "%2Fepisodes%2Ficcjhj%2F"];
const kill = Object.keys(all).filter((k) => k.startsWith("sp_cache_r") && TARGETS.some((t) => k.includes(t)));
const bad = kill.filter((k) => EXCLUDE.some((e) => k.includes(e)));
if (bad.length || !kill.length) throw new Error("中止: 対象外混入 or 対象なし");
await chrome.storage.local.remove(kill);
console.log("removed", kill.length, "usedPct", Math.round((await chrome.storage.local.getBytesInUse(null)) / 10485760 * 1000) / 10);
```

> **注意**: `chrome.storage.local` は**ブラウザ拡張の API**。エージェントのシェルからは実行できない（Cline は実行不可・ユーザーがコンソールで実行する運用）。

**ストレージ実体（2026-11-30 特定・読み取りのみ）**
```
C:\Users\Tatitle\AppData\Local\Google\Chrome\User Data\Default\Local Extension Settings\agaiiildjcknbpmbbenfhmkfdmpddooe
```
（`sp_cache_r` / `ctxp` の出現で同一性確認。LevelDB はブロック圧縮のため、**alias 分の実容量はコンソールの `getBytesInUse` 差分でしか測れない**）

## 6. 検証

```powershell
node D:/Workspace/scratch/run_all_tests.js       # 78 ファイル / 756 ケース
node tests/character_name_fixed_vocabulary.test.js   # 辞書 13 テスト
```

- `local-analysis/check_wiki_names2.js` = Wikipedia JA raw（`T:/sp_characters_raw.txt`）から辞書候補を grep する裏取りスクリプト。

## 7. 参照ドキュメント

| ファイル | 管理 | 内容 |
|---|---|---|
| `README.md` | git | 機能概要・設定 |
| `local-analysis/CAPTURE_SUBTITLE_GAP.md` | **git 管理外** | 実測ログの正本（§59〜§63 が直近） |
| `local-analysis/CTXFP_REUSE_DESIGN.md` | **git 管理外** | ctxfp 再利用の設計と §10 の否定的結論 |
| `local-analysis/CTXFP_SUBSEQUENCE_DESIGN.md` | **git 管理外** | **D 案の設計**（部分列一致・リスク評価・条件付き見送り推奨） |
| `local-analysis/CACHE_ALIAS_ABOLITION_DESIGN.md` | **git 管理外** | **E 案の設計**（alias 廃止/軽量化・D との同時評価マトリクス・E2 推奨） |
| `local-analysis/PRUNE_APPLY_RUNBOOK.md` | **git 管理外** | prune の適用手順 |
| `local-analysis/STYLE_DVD_AND_DEFAULTS.md` | **git 管理外** | スタイル（DVD/kotera/plain/simple）の既定 |
| `docs/HANDOVER_SOUTHPARK.md`（本ファイル） | git | 状態・保留・次の一手 |

## 8. 触らない（契約・禁止）

- **`EXCLUDE_WAIT_MAX_MS`**: 既存テストで契約化済み。**変更しない**。
- **`TRANSLATION_REVISION`**: 辞書追加では上げない（テスト #10）。
- **実在人物の固有名**: 辞書に入れない（テスト #9 が `Streisand`/`ストライサンド`/`Tom Cruise` 等を検出して落とす）。
- **Loading 中のレイアウト（`style.css` の `body.is-loading` 系）**: ワークスペース全体の絶対禁止ルール。
- **content.js を更新した後は動画タブを F5 リロードする**: 旧 content.js のままだと `render` に `keyParts` が無く、
  KEYDIFF が「比較 0 件」になり **D 層が実欠落に見える誤判定**を起こす（§73・§74 で実証）。