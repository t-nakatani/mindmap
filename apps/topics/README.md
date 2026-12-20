# トピック整理（apps/topics）

音声の通話で話したトピックを、Claude のスレッドのように1件ずつ並べるスマホ向けの PWA。通話ごとにはまとめず、分け方は「進行中」と「終わった」だけ。デザインは Claude の Design キャンバス「トピック整理 PWA デザイン」（一覧とトピックの経緯の2画面）。作りは `apps/daily` と同じ。

- 書くのは Claude。音声の通話の相手をしている Claude が、通話の終わりに MCP の `topic_upsert` で、話したトピックを登録・更新する（通話の文字起こしをアプリが取りに行く手段は無いため）。`mention.quote` に Tomoya の言葉をそのまま短く入れ、画面ではそれが思い出す手がかりになる。
- 状態: `me`（要対応）・`wait`（検討中）が進行中、`done`（決定）・`drop`（見送り）が終わった。終わったトピックに経緯が足されると、`state` を渡さなければ検討中に戻る。人は画面のスワイプで進行中⇄終わったを切り替える。

## ファイル

- `src/topics.ts`: トピックと経緯の形と操作（SQL の関数だけを受け取る）。試験は `test/topics.test.ts`（node:sqlite で動く）。
- `src/store.ts`: Durable Object `TopicStore`（人ごと、`user:<email>`）。`/api/topics` の口。
- `src/worker.ts`・`src/access.ts`: 入口と Cloudflare Access の JWT の確認（`apps/daily` と同じ）。`/t/<id>` はページを返す。
- `src/mcp.ts`: MCP の道具 `topic_list`・`topic_get`・`topic_upsert`・`topic_delete`。入口は OAuth（`OAUTH_KV`）。
- `public/`: 画面（`index.html`・`app.js`、依存なし）、`manifest.webmanifest`、`sw.js`（オフラインで最後の一覧を出す）、アイコン。
  - 一覧は2ページを横に並べた scroll-snap。上の切り替えか左右フリックで移る。行は左へスワイプで「終わった」（終わった側は「再開」）。行を横にずらし切った後の次のフリックでページが移る。
  - 経緯の画面は右から重なり、左端から右へ引くと戻る（スタンドアロンの PWA には OS の戻る操作がないため）。一番上で下へ引くと更新。

```sh
npm install       # リポジトリのルートで（workspaces）
npm test          # このフォルダで。トピックの操作の試験
npm run dev       # http://127.0.0.1:4383（Access 未設定なので local の1人として動く）
npm run deploy    # 個人アカウント（profile personal）の Worker topics へ
```

## 初回の配置（daily-todo と同じ手順）

1. `npm run deploy`（KV `OAUTH_KV` は cf が作る）
2. Zero Trust で Access アプリ `topics`（`topics.tomoya-12.workers.dev`、OTP のみ、共有ポリシー `personal-owner`）を作る
3. `/mcp`・`/token`・`/register`・`/.well-known/*` をバイパスする Access アプリ `topics-mcp` を作る
4. secret `ACCESS_TEAM_DOMAIN`（`https://tomoya-12.cloudflareaccess.com`）と `ACCESS_AUD`（手順2のアプリの AUD）を入れる
5. claude.ai に `https://topics.tomoya-12.workers.dev/mcp` をカスタムコネクタとして足す
6. iPhone の Safari で開き、共有 → ホーム画面に追加
