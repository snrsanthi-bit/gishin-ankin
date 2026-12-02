# Discord への中継（Cloudflare Workers）

Render の無料サーバーは出口IPを他の人と共有しているため、Discord（Cloudflare）にIPごと一時的にブロックされることがある（429・HTMLのエラーページ・retry-after が数時間）。ログインのときにサーバーから Discord へ問い合わせる部分だけを、Cloudflare Workers から出し直す。

- 置くのは `discord-relay.js` の1ファイルだけ（ビルド不要）
- 通すのは `POST /oauth2/token` と `GET /users/@me` だけ。合言葉が合わなければ断る
- 無料枠（1日10万リクエスト）で足りる。ログイン1回につき2リクエスト

## 置き方

1. https://dash.cloudflare.com でアカウントを作る（無料）
2. Workers & Pages → Create → 「Hello World」から作る。名前は例：`gishin-ankin-relay`
3. Deploy したあと「Edit code」を開き、中身を `discord-relay.js` に丸ごと置き換えて Deploy
4. Settings → Variables and Secrets → Add で、Type を **Secret** にして `RELAY_SECRET` を入れる
   - 値は手元で `openssl rand -base64 32` で作る（BOT_LOGIN_SECRET とは別の値にする）
5. Render の Environment に2つ足す
   - `DISCORD_RELAY_URL` = `https://gishin-ankin-relay.（アカウント名）.workers.dev`（Workers の画面に出るURL）
   - `DISCORD_RELAY_SECRET` = 4 と同じ値
6. Render で Manual Deploy。起動ログに `ログイン：Discord（中継）・Bot` と出れば中継を通っている

## 確かめ方

```sh
curl -i https://gishin-ankin-relay.（アカウント名）.workers.dev/users/@me
```
→ `403 forbidden` なら、置けていて合言葉の確認も効いている。

## 注意

- 中継のコードに `console.log` を足さない（トークンやシークレットが通るため）
- 合言葉を変えるときは、Workers と Render の両方を同じ値にする
- 中継をやめるときは、Render の `DISCORD_RELAY_URL`・`DISCORD_RELAY_SECRET` を消せば直接つなぐ形に戻る
