# AI に相談

画面の左メニュー「AI に相談」から、登録済みのデータについて質問できる。AI は**読むだけ**で、データは変えない。
**既定はオフ**。設定していない環境には入口が出ない。

## 有効にする前に

有効にすると、質問と AI が読んだ業務データ（氏名・タスク名・工数・日報のメモなど）が**外部の AI サービスへ送られる**。
「運用中は社外へアクセスしない」で使っている環境では、送ってよいかを先に確認すること。
個人の契約をチームで共有してよいかは、AI の提供会社の規約で確認すること（このリポジトリでは未確認）。

## 有効にする

`.env` に次を入れて、`assist` を含めて起動する。

```
ASSIST_URL=http://assist:8200
ASSIST_KEY=長いランダム文字列
CLAUDE_CODE_OAUTH_TOKEN=...   # `claude setup-token` で作る。または ANTHROPIC_API_KEY
```

```
docker compose --profile assist up -d --build
```

- サーバーから AI サービスへ出られる必要がある。
- `ASSIST_MODEL`（backend）でモデルを指定できる。空なら CLI の標準。
- `docker-compose.offline.yml` も同じ。**`docker-compose.prod.yml`（EC2・GHCR）には入れていない**
  （assist のイメージを CI で作る変更が要る）。

### GitHub Copilot を使う場合

```
ASSIST_URL=http://assist:8200
ASSIST_KEY=長いランダム文字列
ASSIST_CLI=copilot
COPILOT_GITHUB_TOKEN=github_pat_...
```

- トークンは GitHub の Settings → Developer settings → Fine-grained tokens で作り、
  Account permissions の「Copilot Requests」を付ける。`ghp_` で始まる classic トークンは使えない。
- Copilot を使える契約のアカウントが必要。利用量はトークンの持ち主に集まる。
- `ASSIST_CLI` を切り替えたら `--build` で作り直す（入れる CLI が変わる）。

## しくみ

    画面 → backend /api/assist/ask（裏のスレッド）→ assist コンテナが CLI を1回起動
                                                   └ MCP の道具 → backend /api/assist/data/…（読むだけ）

- 道具の定義と中身は [backend/app/assist_data.py](../backend/app/assist_data.py) だけ。足すときは assist の作り直しは不要。
- AI が持つトークンは、実行中の質問にだけ有効で、`/api/assist/data/…` 以外では使えない。
- CLI には組み込みの道具（shell・ファイル・Web）を与えない。backend の秘密もこのコンテナには無い。
- 履歴は本人だけが読め、30日で消える。バックアップには入れない。
- 絞り込み・集計・件数は道具の側で出す（AI に数えさせると数え間違える）。
- 参照・数式・ステータスの列は画面でだけ計算するので、AI は読めない（回答でそう断る）。

## 開発

- テスト: backend は `tests/test_assist.py`（偽の受付）、assist は直下で `python -m unittest assist.test_assist`。
- コンテナを使わず、CLI にログイン済みの PC で受付を直接動かすこともできる。
  `ASSIST_CLI=claude`・`ASSIST_KEY`・`ASSIST_HOST=127.0.0.1` を入れて `python -m assist.receiver`、
  backend 側は `ASSIST_URL=http://host.docker.internal:8200` と、その PC から backend を呼べる `ASSIST_API_URL`。
- `ASSIST_CLI=copilot` は Copilot CLI 1.0.128 と偽のモデルで、道具が `app` の読み取りだけになることを確かめた。
  GitHub の認証を通した実機では未確認。
