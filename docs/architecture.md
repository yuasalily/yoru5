# アーキテクチャ解説

このドキュメントでは、`yoru5` の構造と主要な設計判断を説明します。プロトコルや画面仕様の定義自体は[仕様書 (docs/spec.md)](spec.md)を参照してください。

## 設計を規定する制約

`yoru5` は広告なし・維持費ゼロ・完全非永続を前提としています。この方針が3つの技術選定を直接決めています。

- **静的配信の分離。** `wrangler.jsonc` の `assets.directory` に `./public` を指定し、HTML・CSS・JS は Workers Static Assets から返却します。営業時間外のアクセスや画面表示で Worker と Durable Object を起動しない設計です。あわせて `public/_headers` でセキュリティヘッダー (`CSP`、`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`) を付与し、`public/robots.txt` も静的に配信します。
- **単一 Durable Object と完全オンメモリ状態。** 全ユーザーを単一の `ChatRoom` インスタンス (`env.CHAT_ROOM.idFromName("global")`) に集約し、接続一覧と待機列をメモリ上の `Map` と配列だけで保持します。D1、KV、R2 のような永続化ストレージは使いません。
- **通常の WebSocket API を採用。** Hibernation API を使わず、`WebSocketPair` と `server.accept()`、および `setInterval` と `setTimeout` でライフサイクルを管理します。対象が毎日23:00から24:00 (JST) の1時間に限定されており、常駐タイマーの単純さを優先しています。

`wrangler.jsonc` の `migrations` には `"new_sqlite_classes": ["ChatRoom"]` が記載されています。これは Cloudflare 無料枠の Durable Object で SQLite バックエンド指定が必須であるためであり、`ChatRoom` 自体は SQLite ストレージへ一切書き込みません。

## リクエストとセッションの流れ

ブラウザからチャット成立・終了までの経路は、フロントエンド・Worker エントリ・Durable Object の3層に分かれます。

```
ブラウザ (public/index.html + public/app.js)
  │ 1. JST 23:00-23:55 判定 + BroadcastChannel 多重タブ確認
  │ 2. Turnstile トークン取得 (または localhost の ?dev_bypass=1)
  │ 3. GET /ws?token=<token> (Upgrade: websocket)
  ▼
Worker エントリ (src/index.ts の handleWorkerRequest)
  │ 4. パス (/ws)・メソッド (GET)・Upgrade ヘッダー検証
  │ 5. Origin 一致検証 (不一致は 403)
  │ 6. 受付時間 23:00-23:55 JST 検証 (時間外は 403)
  │ 7. Turnstile Siteverify 検証 + 受付時間再検証 (失敗・時間外は 403)
  │ 8. idFromName("global") へ転送
  ▼
Durable Object (src/chat-room.ts の ChatRoom)
  │ 9. 受付時間 23:00-23:55 JST 再検証 (時間外は 403) + 同時接続上限 MAX_CONNECTIONS 確認 (超過は 503)
  │ 10. queued 送信 → 待機列 (queue) へ登録 → 2名揃えば matched 送信
  │ 11. message 受信時にコンテンツ検査と連投制限を実行し、相手へ配信
  └ 12. タイムアウト・退出・違反・閉店時刻で双方を終了しソケットを閉じる
```

### Worker エントリの防御設計

`src/index.ts` の `handleWorkerRequest` は、コストが低い検査から順に実行して早期リターンします。具体的にはパス・HTTPメソッド・`Upgrade` ヘッダー・`Origin`・JST 受付時間の順に弾き、すべて通ったリクエストだけ Turnstile Siteverify への外部 `fetch` と Durable Object 呼び出しへ進めます。これにより、営業時間外や不正なオリジンからのリクエストで外部通信と DO 起動を防ぎます。さらに Turnstile 検証完了後と `ChatRoom.fetch()` の入り口でも 23:00-23:55 (JST) の受付時間を再検証し、検証中に 23:55 の境界を越えた接続も `403` で拒否します。

### ChatRoom の状態管理とタイマー

`src/chat-room.ts` の `ChatRoom` は、`sessions` (`Map<string, Session>`) と待機列 `queue` (`string[]`) で全セッションを管理します。各 `Session` は判別共用体で、`kind: "queued"` か `kind: "chatting"` のいずれかの状態を取ります。

タイマーは2種類あります。

- **ルーム全体のタイマー。** 最初の接続時に開始し、`sessions.size === 0` になった時点で `stopRoomTimers()` がすべて停止します。5秒ごとに30秒以上 `ping` がない接続を切る幽霊スイープ (`ghostSweepTimer`)、23:55 (JST) に待機列を `CLOSED` で切断するラストオーダータイマー (`lastOrderTimer`)、24:00 (JST) に全セッションを `CLOSED` で切断する閉店タイマー (`closeTimer`) の3本で構成されます。`DEV_BYPASS_HOURS=true` のときはラストオーダーと閉店のタイマーを張りません。
- **ペアごとの5分タイマー。** 2名のマッチング成立時に1つの `MatchTimer` オブジェクトを双方の `ChattingSession` で共有し、300秒 (`CHAT_DURATION_MS`) 後に双方を `TIMEOUT` で切断します。どちらかが先に終了したときは `terminateSession` が共有タイマーを解除し、相手へ `PARTNER_LEFT` を通知して片付けます。

### モデレーションとプロトコル境界

`src/protocol.ts` と `src/moderation.ts` は副作用のない純粋関数として切り出されています。

- **ペイロード上限とパース。** `parseClientMessage` は UTF-8 で 2048 バイト (`MAX_CLIENT_PAYLOAD_BYTES`) を超えるメッセージや不正な JSON を `null` として無視します。
- **文字数カウント。** `checkMessageContent` は JavaScript の文字列長 `text.length` (UTF-16 コード単位) で 200 文字 (`MAX_MESSAGE_LENGTH`) を判定します。これはフロントエンドの `<input maxlength="200">` と基準を揃えるためです。
- **制御文字と空メッセージ。** 改行を含む ASCII 制御文字 (`0x00` から `0x1F`、および `0x7F`) または空白のみのメッセージは `ignore` を返し、エラーを返さず黙って破棄します。
- **`NG_WORDS` と `DETECT_PATTERNS` の違い。** `NG_WORDS` はカンマまたは改行区切りのリテラル文字列として読み込み、大文字小文字を区別せずに長い語から順にマッチさせます。一致部分は Unicode コードポイント数 (`[...match].length`) 分の `*` に伏字化して相手へ配信し、セッションは維持します。一方、`DETECT_PATTERNS` は改行区切りの正規表現（`i` フラグ付き、構文不正の行は無視）として読み込み、一致した時点で相手へ配信せず送信者を `VIOLATION` で即切断します。
- **連投制限。** `checkRateLimit` は直近10秒間のスライディングウィンドウで5通目以降を `RATE_LIMIT` として拒否します。1セッション中に `RATE_LIMIT` に3回達すると `VIOLATION` として即切断します。

### フロントエンドの構造

`public/app.js` はビルドステップもフレームワークも持たない単一の ES モジュールです。テスト可能性と責務分離のため、4つの部品に分かれています。

- **純粋ヘルパー群。** JST 受付時間判定 (`isEntryOpen`)、残り時間フォーマット (`formatRemainingTime`)、WebSocket URL 組み立て (`buildWebSocketUrl`)、サーバーメッセージ検証 (`parseServerMessage`)、IME 変換中の Enter 抑止 (`shouldSendOnKeydown`) を担います。
- **`createTabGuard`。** `BroadcastChannel("yoru5-tab-guard")` 上で `probe` と `occupied` を交換し、先に開いたタブ（`openedAt` が早いタブ、同時刻なら `tabId` が辞書順で小さいタブ）だけを残して後発タブを `MULTI_TAB` へ遷移させます。
- **`createAppShell`。** DOM 要素の取得と画面切り替え、メッセージ追加 (`textContent` のみを使用し XSS を防止)、カウントダウン表示をカプセル化します。
- **`createChatClient`。** Turnstile の遅延ロード、WebSocket 接続、15秒間隔の `ping` 送信、250ミリ秒間隔のカウントダウン更新、`beforeunload` の登録解除、再入場時の状態初期化を管理します。

## テスト設計

`pnpm test` は Miniflare や Wrangler のランタイムを起動せず、Node.js 上の Vitest だけで全181テストを実行します。これを成立させているのが、各エントリポイントの依存性注入です。

- `handleWorkerRequest` は `WorkerEntryDeps` (`now`, `fetchFn`) を受け取り、時刻と Turnstile 検証を差し替えます。
- `ChatRoom` コンストラクタは `ChatRoomDeps` (`createSocketPair`, `createId`, `now`) を受け取り、テスト側が `FakeChatSocket` と `vi.useFakeTimers()` でソケット切断や300秒・23:55・24:00タイマーを決定的に検証します。
- `public/app.js` は `document` がない環境でもモジュール読み込み時に自動初期化しないガード (`if (typeof document !== "undefined" && document.getElementById("app"))`) を持ち、`createAppShell` と `createChatClient` に偽の DOM・`WebSocket`・`BroadcastChannel` を渡して検証します。

## 開発者がつまずきやすい点

コードを読むときに誤解しやすい仕様上の細部をまとめます。

- **バイパス設定はサーバーとクライアントの2箇所にある。** サーバー側の `.dev.vars` (`DEV_BYPASS_HOURS=true`, `DEV_BYPASS_TURNSTILE=true`) だけでは、営業時間外にブラウザが `CLOSED` 画面を出して接続しません。ローカル検証では URL に `?dev_bypass=1` を付け、`localhost` または `127.0.0.1` で開きます。
- **`public/index.html` の `data-sitekey` は空文字が初期値。** `#turnstile-container` の `data-sitekey=""` が空のままでは、通常モードで `ensureTurnstile()` が早期リターンし、「入室する」ボタンも無効化されます。`test/frontend-helpers.test.ts` は `data-sitekey=` 属性の存在のみを検証するため、本番サイトキーを設定してもテストは通ります。また `.github/workflows/deploy.yml` が本番デプロイ前に空文字の `data-sitekey` を拒否します。
- **ログと個人情報の出力禁止。** デバッグ時でも `console.log` に IP アドレスやチャット本文を残してコミットしないでください。リポジトリの公開自体が非永続性の証明になっています。
- **時刻ロジックはサーバーとクライアントに両方ある。** `src/time.ts` と `public/app.js` の両方に `isEntryOpen` があります。営業時間の境界条件を変更する場合は両方と、`test/frontend-helpers.test.ts` 内の整合テストを合わせて確認してください。
