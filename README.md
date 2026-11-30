# South Park AI Translate (Mod版 v2.2.4)

アニメ「サウスパーク (South Park)」公式サイト（southparkstudios.com）の動画字幕を、
Gemini AI または DeepL API を使って自動翻訳する Chromium 系ブラウザ用拡張機能です。

本拡張は、DeepL API を利用した字幕翻訳拡張をベースに、
Gemini をはじめとする複数の AI モデルへの対応、トークン切替、
翻訳キャッシュ、字幕表示の調整などを追加した Mod 版です。

Original by potproject

**通常利用（デフォルト）**は **原作風（`style=kotera`）** です。従来の日本語吹替・字幕の雰囲気を意識した訳で、原文の意味・冗談・罵倒の強さは保ちます。

**原作風（内部値 `style=kotera`・UI「原作風」）**は、従来の日本語吹替・字幕の雰囲気を意識した訳です。キャッシュは **翻訳ルール世代・エピソード・エンジン・モデル設定・スタイル**ごとに分離されます（キー形式は下記）。**直訳（simple）に切り替えたエピソードは再翻訳が必要**です（kotera キャッシュを simple では読み込みません）。

### 翻訳ルール世代とキャッシュ（手動削除なし運用）

翻訳プロンプト・口調・固有名詞表・訳に効く後処理を変えたときは、リポジトリ内 **`translation_revision.js` の `TRANSLATION_REVISION`** を上げます（拡張の `version` とは別）。

**ユーザーが行うこと（原則これだけ）**

1. **拡張機能を再読み込み**（`chrome://extensions` → この Mod の「更新」）
2. **動画タブを再読み込み**

再読み込み後は **現世代のキャッシュキー**だけを読み書きします。旧形式・旧世代の `chrome.storage.local` データは**削除しません**が、**通常再生では読み込みません**（キャッシュミス時に旧訳へ黙ってフォールバックしません）。そのため **再翻訳が発生し得ます**。再生直後の先読みでも API が呼ばれる場合があります。

**ストレージキー例（現世代）:**  
`sp_cache_r{世代}_{エピソードパスURLエンコード}_{engine}_{モデル設定}_{style}`

例: `sp_cache_r2_%2Fepisodes%2F..._gemini_gemini-flash-latest_kotera`

ポップアップの「キャッシュ削除」は、旧キー・新キーを問わず `sp_cache_` プレフィックスのまとめて削除用です（任意）。

---

## 🌟 主な特徴

- **原作風（通常の既定）**
  - 従来の日本語吹替・字幕の雰囲気を意識した訳。字幕 ID 単位で訳を保持し、同じ英文の繰り返しでも cue ごとに対応。
- **直訳**
  - 原文に忠実な直訳。キャラ口調の再現は行いません。
- **Google Gemini API 対応（無料枠で利用可能）**
  - Gemini 1.5 Flash を使用し、前後の文脈を把握した高精度な字幕翻訳。
  - Google AI Studio の無料キーで全エピソード視聴可能。
- **日英バイリンガル二重字幕**
  - 英語（原文スラング）＋日本語の2段同時表示が可能。英語学習にも最適。
- **ダークテーマ対応の字幕オーバーレイ**
  - 動画プレイヤー上に半透明ダーク背景で綺麗にレンダリング。
- **字幕ローカルキャッシュ**
  - 一度翻訳したエピソードはローカルにキャッシュされ、巻き戻しや再視聴時にAPIを再消費しません。
- **ビルド不要の即時インストール**
  - npm/Vite 等のビルド環境が不要で、フォルダを指定するだけで Chrome に追加できます。

---

## 🚀 インストール手順

1. Google Chrome または Chromium 系ブラウザ（Edge / Brave / Vivaldi 等）を開きます。
2. アドレスバーに `chrome://extensions` と入力して拡張機能管理画面を開きます。
3. 画面右上の **「デベロッパー モード」** を ON にします。
4. 画面左上の **「パッケージ化されていない拡張機能を読み込む」** をクリックします。
5. 本フォルダ（`southpark-gemini-translate-mod`）を選択します。
6. 拡張機能一覧に **「South Park AI Translate (Mod版)」** が追加されれば完了です！

---

## ⚙️ 初期設定（Gemini APIキーの取得）

1. [Google AI Studio](https://aistudio.google.com/app/apikey) にアクセスし、Googleアカウントでログインして無料の API Key を取得します。
2. ブラウザ右上のパズルピースアイコンから本拡張機能をクリックして設定画面を開きます。
3. **Gemini API Key** 欄にキーを貼り付けます。
4. **「接続テスト」** ボタンを押して「Gemini API 接続成功！」と表示されることを確認します。
5. **「原作風」** を選び、字幕表示形式を設定して **「設定を保存」** をクリックします。

---

## 📺 視聴方法

1. [South Park Studios エピソード一覧](https://www.southparkstudios.com/episodes) を開きます。
2. 好きなエピソードを再生します。
3. 動画が開始されると、右上に「翻訳中...」と表示され、数秒で日本語字幕・二重字幕が反映されます。

---

## キャラクター口調（v2.2.4）

v2.2.3 までのエピソードセッション、翻訳キュー、キャッシュのマージ保存、タイムアウト、再試行分類はそのままです。その上に、話者タグがある発話だけを対象にしたキャラクター処理を足しています。

- 話者は `cue.voice` または字幕の `<v 名前>` だけから取ります。本文に Cartman や Eric があること、I/my/me だけでは話者にしません。複数話者の cue や、voice と `<v>` が食い違う cue は一人の話者として扱いません。
- 話者情報を取得できない発話には、後処理による一人称補正を行いません。プロンプトが訳文をどう出すかとは別です。
- 明示的にカートマンと判定できた発話だけ、保存時と表示時に同じ処理で「あたし」を「おいら」へ寄せます。すべての場面で「おいら」になるわけではありません。
- 「ケニーのセリフをマスク化する」（`mask_kenny_mumble`）は未設定のとき ON です。保存済みの false は ON に戻しません。ON のあいだ、話者としてケニーと判定できた発話は表示時にすべて「(もごもご…)」になります。もごもご発声だけを判定する機能ではありません。他の話者や話者不明の発話はマスクしません。キャッシュにはマスク前の翻訳を残すので、OFF にすると表示は元の翻訳に戻ります。
- 原作風（Gemini の `style=kotera`）では、確認済み話者の口調プロファイルを行ごとに渡します。優先順位は、キャラクター固有指定、確認済み話者のプロファイル、引用や場面で実際に誰の発言か、不明なら中立です。表現傾向は中立を既定にし、性別の二択では口調を強制しません。
- 話者不明の行は、男性・女性へ分類しません。根拠なく「俺／オレ／僕／あたし」や「だぜ／だわ」を足さず、一人称は省略できるときは省略する指示です。原文の怒りや罵倒は穏当化しません。本文の人名、罵倒、怒り、恋愛対象からは口調を決めません。
- S1E11 の 38.8〜40.9 秒「We should go on a cruise or something.」は、話者情報がなく保存済み訳「オレたち、クルーズにでも行こうぜ。」を表示していました。新しい中立指示は、この既存キャッシュへ自動では掛かりません。
- **診断対象（S1E11 固定2件）**: ① 約 33.5〜37.5 秒・`Stan, you know` で始まる cue ② クルーズ行 `We should go on a cruise or something.`（約 38.5〜41.5 秒）。実視聴（2026-11-11）で 1 件目の cue 全文は **`Stan, you know`**（34.8〜36.0 秒）と確定（台本の長文 cue とは分割が異なる）。**キャッシュ削除は診断ログの `orig` と完全一致したときだけ**行ってください。
- 実機確認の診断は上記2件だけ `[SouthPark-AI][diag]` を出します（`diagTargetId`: `s1e11-wendy-stan-you-know` / `s1e11-cruise`）。有効化は次のいずれか（**リロード不要**）: Service Worker で `chrome.storage.local.set({ sp_diag: true })`、または当該タブのコンテンツスクリプト文脈で同じ設定。先に `sp_diag` を付けてからタブを開けば、先読み翻訳時から口調メタを保持します。対象 cue を含むバッチだけ、診断OFFでも応答メタを静かに保存します（コンソールは `sp_diag` 時のみ）。`phase: resolved` と `directiveConfirmed: true` は、生成応答のメタがあるときだけです。`origin: cache` のとき `directive` / `responseModel` は null のまま（推測しない）。訳文に「なぁ」が無くても診断は出ます。ページを開き直すと先読みで翻訳 API が走ることがあります。
- **再翻訳（対象1件・手動）**: ① 当該エピソードの動画タブをすべて閉じる（`scheduleSaveEpisodeCache` の約1秒デバウンス待ち）。② `sp_diag: true`。③ 拡張をリロード。④ ページを開き 35 秒付近で `[SouthPark-AI][diag]` の **`orig`・`cueStart`・`cueEnd`・`speaker`・`origin` を記録**。⑤ ストレージキー `sp_cache_r{世代}_%2Fepisodes%2F44i3y3%2F..._{engine}_{model}_{style}`（`translation_revision.js` の世代・自分の設定に合わせる）から、**記録した `orig` と完全一致するプロパティだけ**を別名バックアップ（例: `sp_cache_..._kotera.bak-20261111-wendy-stan`）してから削除。⑥ タブを開き直して再生成。既存の別バックアップは上書きしない。全削除はしない。
- プロファイルが有効なのは Gemini の原作風だけです。直訳の Gemini と DeepL には、この口調表を渡しません。DeepL は口調パラメータを持たず、話者タグ付きの原文をそのまま翻訳対象にします。
- 話者タグが字幕に無い行は、翻訳リクエストへ話者を載せられません。話者不明のまま中立指示だけを渡します。ウェンディと推測して再翻訳しません。
- 指示を足しただけで翻訳品質が保証されるわけではありません。すでに保存されている字幕キャッシュへ、新しいプロンプトは自動では掛け直されません。キャッシュの削除は手動です。同一の原文を別話者が言った場合、キャッシュは原文テキストだけで共有されます。

### 実視聴ログ（S1E11・診断対象2件のみ・2026-11-11）

kotera 向け話者不明ルール整理後、**当該2件だけ**新規生成（`origin: response`）で改善を確認した。作品全体の翻訳品質の保証ではない。話者をウェンディ等と推測せず、拡張上も `speaker: null` のまま話者不明向け中立方針が効いていると判断した（この2件に限る）。

| 原文（`orig`） | 新規訳（`beforePost` / `shown`） | 備考 |
| --- | --- | --- |
| `Stan, you know` | `スタン、あのね` | `cueStart`〜`cueEnd` 約 34.8〜36.0 秒 |
| `We should go on a cruise or something.` | `クルーズにでも行こうよ。` | 旧キャッシュ例は「オレたち、クルーズにでも行こうぜ。」 |

共通（ログ上）: `phase: resolved`, `directiveConfirmed: true`, `speaker: null`, `beforePost` と `shown` は同一。

**未確認事項**: 1 件目で `settingsModel`: `gemini-flash-lite-latest`、`responseModel`: `gemini-flash-latest` が不一致。この結果を **Flash Lite の実績とは扱わない**（実際に応答したモデルと UI 設定の対応は未調査）。

自動テスト（`tests/content_profile.test.js` 等）はプロンプト組み立ての確認であり、上記実視聴結果の代替ではない。

### 一人称回帰例（S1E11・API未再実行）

| ID | 原文 | 画面上の問題訳（記録） | 状態 |
| --- | --- | --- | --- |
| `s1e11-stan-present-best` | `See? She liked my present the best!` | `ほらね？あたしのプレゼントが一番だってさ！`（視聴者はスタン発話と確認。本文に話者名なし） | コード調査・自動テストのみ。実モデル再翻訳は **未実施**（`regression_first_person_sightings.js`） |

期待方向: 話者未確定なら一人称省略可。`cue.voice` / `<v>` で Stan が確認できたときだけ承認済み「オレ」。この1文の固定置換は行わない。同一スクショの英日同時表示は表示競合の参考資料であり、画像だけでちらつき原因とは扱わない。

```bash
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_first_person_regression.test.js
```

## 🧪 自動テスト実行手順

作業ディレクトリはリポジトリルート（`D:\Workspace`）です。Node.js だけで実行でき、外部ライブラリも有料 API も使いません。

```bash
# 非同期安全性・キュー並列数・キャッシュ競合防止・インフライト重複抑止テスト（9項目）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content.test.js

# 字幕表示同期（再生位置と cue 時刻窓）テスト（9項目）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_render.test.js

# オーバーレイ描画・ネイティブ字幕抑止・DOM更新スキップ（10項目）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_render_display.test.js

# 通常経路 simple（キャラ無効・キャッシュ区分・ID対応）テスト（9項目）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_simple.test.js

# kotera 機能（口調プロファイル等）— スタイル kotera 明示時のみ
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_profile.test.js

# 話者抽出、カートマンの一人称、ケニーマスク、設定値、プロンプト、古いセッションの破棄（23項目）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_character.test.js

# 口調プロファイルの対応付け（プロンプト組み立て。翻訳品質そのものではない）
node browser/chromium_crx/southpark-gemini-translate-mod/tests/content_profile.test.js

# 拡張機能全体の統合テストスイート（5項目）
node browser/chromium_crx/test_mod_suite.mjs

# 全テスト一括（78 ファイル）。緑の基準 = tests 78 / fail 0 / [PASS] 746、約15秒
node --test --test-concurrency=4 "browser/chromium_crx/southpark-gemini-translate-mod/tests/*.test.js"

# 1 ファイルだけ切り分けて再実行する場合（実タイマー依存のテストの間欠失敗を見たいとき）
node --test --test-concurrency=1 "browser/chromium_crx/southpark-gemini-translate-mod/tests/content_deepl_inflight_orphan.test.js"
```

> **`node --test` を使うときの注意**（2026-11-29 実測）
>
> - **ディレクトリ指定は不可**：`node --test tests` は `Cannot find module` で exit 1。
>   グロブ指定（`"…/tests/*.test.js"`）が必須で、helper と fixture は対象外になります。
> - **並列度は下げて使う**：省略すると既定（この機械で 11 並列）で走り、実タイマー依存の
>   `content_deepl_inflight_orphan.test.js` が間欠的に失敗することがあります。
>   `--test-concurrency=4` で 78/78 緑（約 15 秒）を確認済みで、`--test-concurrency=1` の全件走りは未実測です。
> - 1 ファイルの切り分けは、上のコマンドのファイル名を書き換えて行います。

---

## 📦 インストール

### ZIPから
1. ZIPを解凍します。
2. `chrome://extensions` を開き、デベロッパーモードを有効にします。
3. 「パッケージ化されていない拡張機能を読み込む」で解凍したフォルダを選択します。

### CRXから
- 自己署名CRXのため、Chromeによって警告が表示される場合があります。

## 🔑 APIキー

- Gemini / DeepL のAPIキーは、ユーザー自身が取得・入力してください。
- キーは `chrome.storage.local` に保存されます。
- 翻訳対象の字幕テキストは、選択した翻訳サービスへ送信されます。

## 🗄️ データ

- 翻訳結果は `chrome.storage.local` にキャッシュされます。
- 開発者が収集・送信するサーバーはありません。

## ⚠️ 免責

- 本拡張は非公式のファンメイド拡張です。
- 公式サイトの仕様変更により、動作しなくなる場合があります。
- 翻訳の正確性は保証しません。
- APIの利用料金・利用規約の遵守は利用者の責任です。

---

## 📝 ライセンス

GPLv3 (Original by potproject)
