# AGENTS.md

## Source of Truth
- 機能・仕様・プロトコルはすべて `docs/spec.md` に従う。
- `docs/spec.md` に記載のない機能や設定を独断で追加しない。

## Tech Stack & Tooling
- Runtime: Cloudflare Workers (TypeScript) + 単一 Durable Object (`ChatRoom`)
- Frontend: Workers Static Assets（フレームワーク不使用の静的 HTML / CSS / JS）
- Package Manager: `pnpm`（`npm` / `yarn` / `bun` は使用しない）
- Formatter / Linter: Biome (`@biomejs/biome`)

## Architecture Constraints
- 永続化ストレージ（D1 / KV / R2 等）は使用しない。状態はすべてオンメモリで管理する。
- Durable Object は通常の WebSocket API を使用し、Hibernation API は使用しない。
- IPアドレス、チャットログ、個人情報を出力・保存しない。
- シークレット（Turnstile シークレット、NGワード、検知パターン）はコードに直書きせず、環境変数 / `.dev.vars` から読み込む。

## Local Development
- ローカル検証用に `.dev.vars` で以下のバイパス用フラグを許可する（本番環境では未設定＝無効とする）：
  - `DEV_BYPASS_HOURS=true`（23:00-24:00 JST 以外の時間帯でも動作確認可能にする）
  - `DEV_BYPASS_TURNSTILE=true`（Turnstile 検証をスキップする）

## Commands
- 開発サーバー起動: `pnpm dev`
- 型チェック: `pnpm typecheck`
- Lint / Format チェック: `pnpm check`
- テスト実行: `pnpm test`

## Coding Rules
- 変更は最小限にとどめ、不要な抽象化や依存パッケージを追加しない。
- 作業完了前に `pnpm check` と `pnpm typecheck` を通す。