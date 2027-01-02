# 開発リファレンス

このドキュメントは、ファイル構成、コマンド、環境変数、テスト一覧を引くためのリファレンスです。仕様の詳細は[仕様書 (docs/spec.md)](spec.md)、設計意図は[アーキテクチャ解説 (docs/architecture.md)](architecture.md)を参照してください。

## ファイル構成

主要なファイルとディレクトリの役割は次のとおりです。最新のファイル一覧は `find . -maxdepth 3 -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/.wrangler*' | sort` で再取得できます。

| パス | 役割 |
| :--- | :--- |
| `src/index.ts` | Worker エントリポイント。`/ws` の入り口検証と `ChatRoom` (`global`) へのルーティング |
| `src/chat-room.ts` | 単一 Durable Object (`ChatRoom`)。待機列、1対1マッチング、タイマー、メッセージ配信、切断処理 |
| `src/env.ts` | `Env` 型定義、開発バイパス判定 (`isBypassEnabled`)、同時接続上限パース (`getMaxConnections`) |
| `src/time.ts` | JST 営業時間・ラストオーダー判定と残りミリ秒計算 |
| `src/turnstile.ts` | Cloudflare Turnstile Siteverify API クライアント (`verifyTurnstileToken`) |
| `src/protocol.ts` | クライアント・サーバー間の JSON メッセージ型定義、2048バイト上限チェック、パーサー |
| `src/moderation.ts` | 制御文字・200文字制限、`NG_WORDS` 伏字化、`DETECT_PATTERNS` 検知、10秒5通の連投制限 |
| `src/topics.ts` | マッチング時にペアへ配信するランダムなトークテーマ一覧と選択関数 (`pickRandomTopic`) |
| `public/index.html` | 全6画面 (`CLOSED`, `IDLE`, `QUEUED`, `CHATTING`, `ENDED`, `MULTI_TAB`) の静的マークアップ |
| `public/app.js` | クライアントロジック。時刻判定、多重タブ抑止、Turnstile、WebSocket、UI 制御 |
| `public/style.css` | 画面スタイル定義 |
| `public/_headers` | Workers Static Assets のレスポンスセキュリティヘッダー定義 (`CSP`, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`) |
| `public/robots.txt` | クローラー向け `robots.txt` |
| `wrangler.jsonc` | Cloudflare Workers、Static Assets (`./public`)、Durable Object (`CHAT_ROOM`) の設定 |
| `.github/workflows/ci.yml` | push / PR 時の CI 検証 (`check`, `typecheck`, `test`, `wrangler.jsonc` 検査、`wrangler deploy --dry-run`) |
| `.github/workflows/deploy.yml` | 手動実行 (`workflow_dispatch`) による本番デプロイ。23:00-24:00 JST ガード、`data-sitekey` 検査、品質ゲート後に `wrangler deploy` |
| `docs/deploy.md` | 新規クローンから Cloudflare Workers (`workers.dev`) への本番デプロイ手順 |
| `.dev.vars.example` | ローカル検証用 `.dev.vars` のテンプレート |
| `biome.json` | Biome のフォーマッター（スペース2桁）と推奨リンター設定 |
| `tsconfig.json` | TypeScript の strict 型チェック設定（対象は `src` と `test`） |
| `vitest.config.ts` | Vitest のテスト対象設定 (`test/**/*.test.ts`) |
| `pnpm-workspace.yaml` | `esbuild` と `workerd` のビルド許可設定 |
| `.devcontainer/devcontainer.json` | Node.js LTS + `pnpm` の Dev Container 設定（公開ポート `8787`, `8976`） |

## コマンド一覧

`package.json` に定義されているスクリプトは次の4つです。

| コマンド | 実行内容 | 用途 |
| :--- | :--- | :--- |
| `pnpm dev` | `wrangler dev` | ローカル開発サーバーの起動（既定ポート `8787`） |
| `pnpm check` | `biome check .` | フォーマットと Lint のチェック |
| `pnpm typecheck` | `tsc --noEmit` | TypeScript の型チェック |
| `pnpm test` | `vitest run` | 全ユニット・結合テストの実行 |

`biome.json` の検査対象は `src/**`、`test/**`、`public/**`、`package.json`、`tsconfig.json`、`biome.json`、`vitest.config.ts`、`wrangler.jsonc` です。フォーマット修正を自動適用する場合は `pnpm exec biome check --write .` を実行します。

## 環境変数

`src/env.ts` の `Env` 型で定義されるバインディングと環境変数は次のとおりです。本番ではシークレットを Cloudflare Secrets で設定し、コードやリポジトリへ直書きしません。

| 変数名 | 種別 | 既定値 | 形式・挙動 |
| :--- | :--- | :--- | :--- |
| `CHAT_ROOM` | Durable Object バインディング | なし（必須） | `wrangler.jsonc` で `ChatRoom` クラスに紐付け |
| `TURNSTILE_SECRET_KEY` | Secret | なし | Turnstile Siteverify に渡すシークレットキー。未設定または空文字だと検証失敗 |
| `NG_WORDS` | Secret | なし（無効） | カンマまたは改行区切りの語句リスト。大文字小文字無視で一致文字数分の `*` に伏字化 |
| `DETECT_PATTERNS` | Secret | なし（無効） | 改行区切りの正規表現（`i` フラグ）。不正な正規表現の行は無視。一致で即 `VIOLATION` 切断 |
| `MAX_CONNECTIONS` | 変数 | `500` | 正の安全な整数のみ有効。不正値・未設定時は `500` にフォールバック |
| `DEV_BYPASS_HOURS` | ローカル専用フラグ | 未設定（無効） | 厳密に `"true"` のときのみ JST 営業時間チェックと 23:55・24:00 タイマーを無効化 |
| `DEV_BYPASS_TURNSTILE` | ローカル専用フラグ | 未設定（無効） | 厳密に `"true"` のときのみ Turnstile Siteverify 検証をスキップ |

本番環境では `DEV_BYPASS_HOURS` と `DEV_BYPASS_TURNSTILE` を設定しないでください。

## テスト一覧

`test/` 配下のテストファイル（9ファイル、181テスト。最新件数は `pnpm test` で確認できます）の対応関係は次のとおりです。

| テストファイル | テスト数 | 主な検証対象 |
| :--- | ---: | :--- |
| `test/smoke.test.ts` | 2 | Worker の 404 応答と `ChatRoom` の非 WebSocket 426 応答 |
| `test/env.test.ts` | 5 | `isBypassEnabled` と `getMaxConnections` の境界値 |
| `test/time.test.ts` | 12 | JST 23:00・23:55・24:00 境界と残りミリ秒計算 |
| `test/protocol.test.ts` | 18 | クライアントメッセージのパース、2048バイト上限、シリアライズ |
| `test/moderation.test.ts` | 13 | 制御文字、200文字制限、`NG_WORDS` 伏字化、`DETECT_PATTERNS`、連投制限 |
| `test/worker-entry.test.ts` | 19 | `verifyTurnstileToken` と `handleWorkerRequest` の入り口ガードとルーティング |
| `test/chat-room-lifecycle.test.ts` | 16 | 待機列、1対1マッチング、メッセージ転送、退出・切断、`MAX_CONNECTIONS` |
| `test/chat-room-guards.test.ts` | 17 | 5分タイマー、幽霊スイープ、23:55・24:00 閉店、モデレーションと連投切断 |
| `test/frontend-helpers.test.ts` | 79 | `public/app.js` の全ヘルパー、多重タブ抑止、`createAppShell`、`createChatClient`、`public/index.html` 契約 |

## 変更時のチェックリスト

PR を出す前に、次の項目を確認してください。

- 変更内容が[仕様書 (docs/spec.md)](spec.md)に記載された仕様と一致していること。仕様変更を伴う場合は `docs/spec.md` も同時に更新します。
- 永続化ストレージ、Hibernation API、ログ出力、不要な依存パッケージを追加していないこと。
- シークレットや本番の検知ルールをコードに直書きしていないこと。
- `pnpm check`、`pnpm typecheck`、`pnpm test` の3つがすべて通ること。
- コミットメッセージは既存の履歴に合わせて Conventional Commits 形式（`feat(moderation)`、`refactor(frontend)`、`docs(spec)` のようなプレフィックス）で記述すること。
