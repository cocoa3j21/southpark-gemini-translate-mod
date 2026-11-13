# 字幕分析（1回取得）

本家英語字幕は正解集ではない。ダウンロード JSON は **`local-analysis/`** に置き、Git に入れない。

**ワンショットの意味**: 実行時点で取得可能な cue と、同じ実行環境から参照できる既存訳をまとめる。**全文性は未確認**（本編の全 cue が揃ったとはみなさない）。

## ユーザー操作（この1回だけ）

1. 通常ブラウザで対象エピソードを開き、**普段どおり再生**する（拡張は有効のまま）。
2. コンソールに  
   `[SouthPark-AI] Monitoring track: [subtitles] American English`  
   が出ていることを確認する（**未取得のまま次に進まない**）。
3. **F12 → Console** → 左上のコンテキストで **拡張の content script（当該タブ）** を選ぶ。  
   ※ **ページ** のままだと既存訳は取れない（cue のみのファイルになる）。
4. [`one_shot_episode_analysis.js`](one_shot_episode_analysis.js) を **全文コピーして貼り、Enter を1回**。
5. `sp-analysis-....json` がダウンロードされたら、Cursor チャットに **ファイルを添付**する（または `local-analysis/` に置いてパスを伝える）。

以上。保存・Node・別途ストレージエクスポートは **不要**。分析は Cursor 側で行う。

### 含まれるもの

| ブロック | 内容 |
| --- | --- |
| `collection` | 件数、最初/最後の cue 時刻、動画長（分かれば）、収集方法、**全文性は未検証** |
| `tracks[].cues` | 原文・時刻・id・voice・vTags 等（**実行瞬間にロード済みの cue のみ**） |
| `translationState` | 設定（キー類は除く）、当該パス用 `sp_cache_*` の照合メタと訳エントリ |

### 含めないもの

API キー、認証トークン、Cookie。

## 取得範囲の解釈

- `fullEpisodeTextVerified` は常に **false**。手動で true にしない。
- 最終 cue が動画末尾付近でも **途中欠落なしとは言えない**。
- 自動シーク・全編スキャンはしない。

## 照合メタと実キーの区別

| 用途 | フィールド |
| --- | --- |
| **ストレージ上のキー名** | `translationState.cacheBundles[].storageKey` |
| **世代・エンジン・モデル（照合用）** | `correlationMeta.__revision` 等 |
| **実行時の参照方式** | `keyingStrategy`: `clean_text_key` / `cue_id_map`（README の runtimeLookupKeys 参照） |

## 前回報告の訂正（分析一般化の禁止）

- **4 cue のみ**で「話者メタ欠如が主流」とは言わない。
- `present the best` の「あたし」は **原因未特定**（キャッシュ／モデル／メタ有無はダンプ後に判断）。
- 時刻は **公式ダンプの start/end** がない限り **未確定**。
- **タグ率でプロファイルを弱める案は保留**（P1 相当は未採用）。

## 開発者向け（Cursor のみ）

`tools/analyze_cue_export.mjs` はリポジトリ内でバンドル JSON を読む。ユーザーに実行させない。

```text
# 例（エージェントが実行）
node tools/analyze_cue_export.mjs --bundle local-analysis/sp-analysis-....json
```

## 旧手順

[`browser_dump_cues.js`](browser_dump_cues.js) は cue のみ・ページコンソール向け（非推奨）。
