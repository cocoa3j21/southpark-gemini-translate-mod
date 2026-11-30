---
title: "South Park 公式サイトの字幕を Gemini / DeepL で日本語化する Chrome 拡張"
emoji: "🛠️"
type: "tech"
topics: ["chrome-extension", "gemini", "deepl", "javascript", "字幕"]
published: false
---

## はじめに

海外アニメの公式サイトで動画を視聴するとき、字幕が英語のみだと内容を追いにくいことがあります。本記事では、公式サイトの動画字幕を Gemini または DeepL で日本語化する Chrome 拡張「South Park AI Translate」を紹介します。

本拡張は非公式のファンメイド拡張で、独自の翻訳エンジンとキャッシュ機構を持ちます。翻訳スタイルは「原作風」と「直訳」の2種類で、既定は「原作風」（従来の日本語吹替・字幕の雰囲気を意識した訳）です。

## できること

- 公式サイトの動画字幕を日本語に自動翻訳
- Gemini / DeepL の切り替え
- 日本語のみ / 英日二重 / 英語のみの表示切り替え
- 翻訳結果のローカルキャッシュ
- キャッシュ整理（使用率・保存エラーの確認）

## 対応サイト・対応エンジン

- 対応サイト: South Park 公式サイト
- 対応エンジン: Gemini / DeepL
- APIキーはユーザー自身が取得・入力します

## インストール

### ZIPから
1. GitHub Releases から ZIP をダウンロードして解凍します。
2. `chrome://extensions` を開き、デベロッパーモードを有効にします。
3. 「パッケージ化されていない拡張機能を読み込む」で解凍したフォルダを選択します。

### CRXから
- 自己署名 CRX のため、Chrome によって警告が表示される場合があります。

## APIキーの設定

- Gemini: Google AI Studio で取得
- DeepL: DeepL API で取得
- 拡張の設定画面（popup）で入力して保存
- キーは `chrome.storage.local` に保存されます

## データの取り扱い

- 翻訳対象の字幕テキストは、選択した翻訳サービス（Gemini / DeepL）へ送信されます
- 翻訳結果は `chrome.storage.local` にキャッシュされます
- 開発者が収集・送信するサーバーはありません

## 免責

- 本拡張は非公式のファンメイド拡張です
- 公式サイトの仕様変更により、動作しなくなる場合があります
- 翻訳の正確性は保証しません
- APIの利用料金・利用規約の遵守は利用者の責任です
- 配布状況により、予告なく公開を終了・削除する場合があります

## ライセンス

GPLv3

## リポジトリ・配布物

- リポジトリ: https://github.com/cocoa3j21/southpark-gemini-translate-mod
- Releases: https://github.com/cocoa3j21/southpark-gemini-translate-mod/releases/tag/v2.2.4