# 本番デプロイ手順

このガイドでは、リポジトリを新規クローンした状態から Cloudflare Workers (`workers.dev`、独自ドメイン不使用) へ `yoru5` を本番公開する手順を説明します。各変数の仕様は[開発リファレンス (docs/reference.md)](reference.md)を参照してください。

## 前提条件

作業を始める前に、次を用意してください。

- Node.js (LTS) と `pnpm` (`12.x`)。このリポジトリでは `npm`、`yarn`、`bun` を使いません。
- Cloudflare アカウントと、有効化済みの `workers.dev` サブドメイン。
- 対象リポジトリの GitHub 管理者権限（GitHub Actions の Secrets 登録と手動ワークフロー実行に必要です）。

## 1. クローンしてローカル検証を通す

リポジトリをクローンし、依存関係をインストールして静的チェックとテストを実行します。

```bash
git clone <repository-url>
cd yoru5
pnpm install
pnpm check && pnpm typecheck && pnpm test
```

`biome check .`、`tsc --noEmit`、`vitest run` の3つがすべてエラーなしで終了することを確認します。

## 2. Cloudflare Turnstile ウィジェットを作成する

Cloudflare Dashboard で **Turnstile** を開き、新しいウィジェットを作成します。

1. **Add widget** をクリックします。
2. **Hostname Management** に公開先の `workers.dev` ホスト名 `<worker-name>.<subdomain>.workers.dev` を登録します。既定の Worker 名は `wrangler.jsonc` の `"name": "yoru5"` です。
3. ウィジェットを作成し、発行された **Site Key** と **Secret Key** を控えます。

## 3. 本番用 Site Key を設定して push する

Site Key は公開値です。`public/index.html` の `#turnstile-container` にある `data-sitekey` 属性へ設定します。

```html
<div
  id="turnstile-container"
  class="turnstile-slot"
  data-sitekey="<YOUR_TURNSTILE_SITE_KEY>"
></div>
```

変更後にローカルチェックを実行し、`main` ブランチへコミットして push します。

```bash
pnpm check && pnpm typecheck && pnpm test
git add public/index.html
git commit -m "chore(frontend): configure production Turnstile sitekey"
git push origin main
```

Secret Key は `public/index.html` や Git 履歴へ含めないでください。

## 4. Cloudflare Secrets を検証して登録する

本番環境では `TURNSTILE_SECRET_KEY`、`NG_WORDS`、`DETECT_PATTERNS` を Cloudflare Secrets へ登録します。コードや `wrangler.jsonc` に直書きしないでください。

1. 作業用の一時ファイルとして `ng-words.txt`（カンマまたは改行区切りの伏字語句）と `detect-patterns.txt`（1行1正規表現の即切断パターン）をローカルに用意します。これらは Git へコミットせず、登録完了後に削除してください。
2. `DETECT_PATTERNS` は実行時に `new RegExp(line, "i")` でコンパイルされます。構文エラーのある行は無視され、`u` フラグがないため `\p{...}` や `\P{...}` は意図どおりに動作しません。登録前に次のコマンドで全行を検証します。

```bash
node -e '
const fs = require("node:fs");
const lines = fs.readFileSync("detect-patterns.txt", "utf8").split(/\r?\n/);
let failed = false;
for (const [index, raw] of lines.entries()) {
	const line = raw.trim();
	if (line.length === 0) continue;
	if (/\\[pP]\{/.test(line)) {
		console.error(`Line ${index + 1}: \\p{...} and \\P{...} are unsupported without the u flag`);
		failed = true;
		continue;
	}
	try {
		new RegExp(line, "i");
	} catch (error) {
		console.error(`Line ${index + 1}: ${error.message}`);
		failed = true;
	}
}
if (failed) process.exit(1);
console.log("All detect patterns are valid.");
'
```

3. Wrangler で Cloudflare へログインし、3つのシークレットを登録します。複数行のファイルは標準入力からリダイレクトして渡します。

```bash
pnpm exec wrangler login
pnpm exec wrangler secret put TURNSTILE_SECRET_KEY
pnpm exec wrangler secret put NG_WORDS < ng-words.txt
pnpm exec wrangler secret put DETECT_PATTERNS < detect-patterns.txt
```

4. 登録が終わったら、ローカルの一時ファイル `ng-words.txt` と `detect-patterns.txt` を削除します。

初回セットアップ時に Cloudflare 上へまだ `yoru5` Worker が存在せず `wrangler secret put` が失敗する場合は、先に手順 5 と手順 6 で 23:00-24:00 (JST) 外に初回デプロイを行って Worker を作成し、その直後に手順 4 のシークレット登録を実行してください。`TURNSTILE_SECRET_KEY` が未設定の間は `/ws` 接続がすべて `403` で拒否されます。

本番環境では `DEV_BYPASS_HOURS` と `DEV_BYPASS_TURNSTILE` を決して設定しないでください。設定すると営業時間制限や Turnstile 検証が無効になります。

## 5. GitHub Repository Secrets を登録する

GitHub リポジトリの **Settings** > **Secrets and variables** > **Actions** を開き、次の2つの Repository secrets を作成します。

- `CLOUDFLARE_API_TOKEN` には、Cloudflare Dashboard で **Edit Cloudflare Workers** テンプレートから発行した API トークンを設定します。
- `CLOUDFLARE_ACCOUNT_ID` には、Cloudflare Dashboard の **Workers & Pages** 概要画面に表示される Account ID を設定します。

任意で、GitHub リポジトリの **Settings** > **Advanced Security**（または **Code security**）から **Dependabot alerts** を有効にできます。アラート通知のみであれば `.github/dependabot.yml` の追加は不要です。

## 6. Deploy ワークフローを実行する

本番デプロイは GitHub Actions の **Deploy** ワークフロー (`.github/workflows/deploy.yml`) から手動実行 (`workflow_dispatch`) します。オンメモリで稼働中のチャットが切断されるため、必ず 23:00-24:00 (JST) の営業時間外に実行してください。

1. GitHub リポジトリの **Actions** タブを開き、左メニューから **Deploy** を選択します。
2. **Run workflow** をクリックし、ブランチに `main` を選んで実行します。

ワークフローは次の順序で自動検証とデプロイを実行します。

1. **JST 営業時間ガード。** 現在時刻が 23:00-24:00 (JST) の場合はデプロイを中断します。緊急時に営業時間内へ強制デプロイする必要がある場合のみ、入力パラメータ `force_during_hours` を `true` にして実行してください（接続中のチャットは切断されます）。
2. **`data-sitekey` 検証。** `public/index.html` の `data-sitekey` が空でないことを確認します。
3. **`wrangler.jsonc` 検証。** `DEV_BYPASS_HOURS` と `DEV_BYPASS_TURNSTILE` が含まれていないことを確認します。
4. **品質ゲート。** `pnpm check`、`pnpm typecheck`、`pnpm test` を実行します。
5. **本番反映。** `pnpm exec wrangler deploy` で Workers、Static Assets、Durable Object (`ChatRoom`) を公開します。

## 7. デプロイ後の動作確認チェックリスト

デプロイ完了後、公開 URL `https://<worker-name>.<subdomain>.workers.dev` に対して次を確認します。

1. **セキュリティヘッダーを確認する。** 次のコマンドを実行し、`Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: DENY` が返ることを確認します。

```bash
curl -sI https://<worker-name>.<subdomain>.workers.dev/
```

2. **`/robots.txt` を確認する。** 次のコマンドを実行し、HTTP ステータス `200` と `public/robots.txt` の内容が返ることを確認します。

```bash
curl -i https://<worker-name>.<subdomain>.workers.dev/robots.txt
```

3. **営業時間外の表示を確認する。** 23:00-23:55 (JST) 以外の時間帯にブラウザで `/` を開き、`CLOSED` 画面（「現在は営業時間外です」）が表示されることを確認します。DevTools の Network タブで Turnstile スクリプトの読み込みや `/ws` 接続が発生しないことも確かめます。
4. **営業時間内の Turnstile とマッチングを確認する。** 23:00-23:55 (JST) に通常ウィンドウとシークレットウィンドウの2つで `/` を開きます。`IDLE` 画面に Turnstile ウィジェットと **入室する** ボタンが表示され、双方で **入室する** を押すと Turnstile 検証後に `QUEUED` を経て `CHATTING` へ遷移し、テキスト送受信ができることを確認します。本番の Turnstile ウィジェットで、1回チャット終了後に **もう一度入室する** で再入室できることも確認します。検証エラーやタイムアウト後に **入室する** で再入室できることもあわせて確認します。
5. **ログとトレースの無効化を確認する。** Cloudflare Dashboard で `yoru5` の **Observability** 設定を開き、Workers Logs と Traces がどちらも無効（`wrangler.jsonc` の `observability.logs.enabled: false` および `observability.traces.enabled: false` と一致）であることを確認します。
