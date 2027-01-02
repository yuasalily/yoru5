# yoru5

毎日 23:00 から 24:00 (JST) まで稼働する、1回5分限定の1対1匿名テキストチャットです。Cloudflare Workers、単一 Durable Object (`ChatRoom`)、Workers Static Assets で動作し、ログや個人情報を永続化しません。

## ドキュメント

目的に応じて次の資料を参照してください。

1. [オンボーディングガイド](docs/onboarding.md)で、ローカル環境の構築から1対1チャットの動作確認まで進めます。
2. [本番デプロイ手順](docs/deploy.md)で、新規クローンから Cloudflare Workers (`workers.dev`) への本番公開まで進めます。
3. [仕様書](docs/spec.md)で、営業時間、状態遷移、WebSocketプロトコル、対象外項目を確認します。
4. [アーキテクチャ解説](docs/architecture.md)で、リクエストの流れ、オンメモリ状態管理、モデレーション、テスト設計の意図を把握します。
5. [開発リファレンス](docs/reference.md)で、ファイル構成、コマンド、環境変数、テスト一覧を引きます。
6. [開発ルール](AGENTS.md)で、技術スタック、アーキテクチャ制約、作業完了前の確認項目を確認します。
