# オンボーディングガイド

このガイドでは、`yoru5` のローカル開発環境を構築し、静的チェックとテストを通したうえで、2つのブラウザ画面で1対1チャットを成立させます。すべての手順を終えると、ローカルで変更の検証から手動テストまで自力で回せる状態になります。

## 前提条件

作業を始める前に、次のいずれかの環境を用意してください。

- Node.js (LTS) と `pnpm` をインストールしたローカル環境。動作確認済みのバージョンは Node.js `v26.15.1` と `pnpm` `12.30.1` です。
- `.devcontainer/devcontainer.json` を使う Dev Container 環境。ポート `8787` と `8976` を公開し、コンテナ作成時に `pnpm install` を実行します。

このリポジトリでは `npm`、`yarn`、`bun` を使いません。パッケージ操作はすべて `pnpm` を使用します。

## 1. 依存関係をインストールする

リポジトリのルートで次のコマンドを実行してください。

```bash
pnpm install
```

`node_modules/` が作成され、`esbuild` と `workerd` のビルドが許可された状態で完了します（`pnpm-workspace.yaml` で `allowBuilds` を定義しています）。Dev Container で既に実行済みの場合は、差分なしで終了します。

## 2. ローカル用の環境変数ファイルを作成する

`.dev.vars.example` をコピーして `.dev.vars` を作成してください。

```bash
cp .dev.vars.example .dev.vars
```

`.dev.vars` は `.gitignore` の対象であり、Git には含まれません。初期状態では次の値が設定されます。

```dotenv
TURNSTILE_SECRET_KEY=dummy-turnstile-secret-key
NG_WORDS=example-ng-word
DETECT_PATTERNS=example-pattern
MAX_CONNECTIONS=500
DEV_BYPASS_HOURS=true
DEV_BYPASS_TURNSTILE=true
```

`DEV_BYPASS_HOURS=true` と `DEV_BYPASS_TURNSTILE=true` を有効にすると、23:00 から 23:55 (JST) 以外の時間帯でも Turnstile 検証なしで `/ws` へ接続できます。各変数の詳細は[開発リファレンス](reference.md#環境変数)を参照してください。

## 3. Lint、型チェック、テストを実行する

変更を加える前に、既存の品質ゲートがすべて通ることを確認してください。

```bash
pnpm check && pnpm typecheck && pnpm test
```

すべて成功すると、次の結果が表示されます。

- `biome check .` がエラーなしで終了します。
- `tsc --noEmit` がエラーなしで終了します。
- `vitest run` が全9ファイル、160テストをパスして終了します。

## 4. ローカル開発サーバーを起動する

次のコマンドで Wrangler のローカル開発サーバーを起動してください。

```bash
pnpm dev
```

`wrangler dev` が起動し、`http://localhost:8787` で待ち受け状態になります。静的アセット (`public/`) と Worker (`src/index.ts`)、Durable Object (`ChatRoom`) がすべてローカルで動作します。

## 5. ローカルで1対1チャットを成立させる

同一ブラウザの別タブで開くと、`BroadcastChannel` による多重タブ抑止が働き、2つ目のタブが `MULTI_TAB` 画面でブロックされます。そのため、1対1のマッチング確認には**通常ウィンドウとシークレット（プライベート）ウィンドウ**、または別のブラウザを使用してください。

次の手順で2つの画面から入室します。

1. 1つ目のウィンドウで `http://localhost:8787/?dev_bypass=1` を開きます。`IDLE` 画面が表示され、Turnstile の代わりに**入室する（ローカル開発モード）**ボタンが表示されます。
2. 1つ目のウィンドウで**入室する（ローカル開発モード）**をクリックします。画面が `QUEUED`（「相手を探しています」）に切り替わります。
3. 2つ目のウィンドウ（シークレットウィンドウまたは別ブラウザ）で `http://localhost:8787/?dev_bypass=1` を開き、**入室する（ローカル開発モード）**をクリックします。
4. 両方のウィンドウが `CHATTING` 画面に切り替わり、カウントダウンが `05:00` から進みます。ブラウザのタブタイトルも `● マッチしました - yoru5` に変わります。

`?dev_bypass=1` は `localhost` または `127.0.0.1` でのみ有効です。クエリを付けずに営業時間外に開くと、クライアント側の時刻判定で `CLOSED` 画面になります。

## 6. メッセージ送信とモデレーションを確認する

チャット成立中に、実装済みの主要挙動を手元で確かめてください。

1. 1つ目のウィンドウから通常のテキストを送信します。1つ目の画面に即時表示され、2つ目の画面に相手メッセージとして届きます。
2. 1つ目のウィンドウから `test example-ng-word ok` を送信します。1つ目の画面には元の文字列のまま表示され、2つ目の画面には `test *************** ok` と伏字化されて届きます。セッションは継続します。
3. 1つ目のウィンドウから `example-pattern` を送信します。1つ目のウィンドウは違反検知 (`VIOLATION`) で即切断され、2つ目のウィンドウは相手退出 (`PARTNER_LEFT`) で `ENDED` 画面へ遷移します。

確認が終わったら、ターミナルで `Ctrl+C` を押して `pnpm dev` を停止してください。

## 次に読む資料

ローカルで動かした後に、次の順序でドキュメントを読むとコード全体の見通しが立ちます。

1. [仕様書 (docs/spec.md)](spec.md) を読み、営業時間、状態遷移、WebSocketプロトコル、対象外項目を把握してください。
2. [アーキテクチャ解説 (docs/architecture.md)](architecture.md) を読み、Worker・Durable Object・フロントエンド・テストの設計意図を確認してください。
3. [開発ルール (AGENTS.md)](../AGENTS.md) と[開発リファレンス (docs/reference.md)](reference.md) を確認してから、最初の変更に着手してください。
