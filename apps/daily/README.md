# 日次 ToDo（apps/daily）

1日1ページ（`/2026-11-27`）に `<mind-map>`（`packages/mindmap-element`）を出す。ToDo は画面から外し（2026-12-17）、API・MCP の道具・CLI からも外した（2026-12-21）。ToDo（やること）はマップのノードとして持つ。前の ToDo の表は Durable Object に残っているが読み書きしない。マインドマップ本体の API やログインには頼らず、自分の Worker と Durable Object に保存する。部品を使う側の最初の例。

- `src/worker.ts`: 入口。日付のパスはページを返す。`/api/*` は Cloudflare Access で人を確かめ、人ごとの Durable Object（`user:<email>`）へ渡す。書き込みは同一オリジンだけ。
- `src/access.ts`: Access の JWT（`Cf-Access-Jwt-Assertion`）の確認。secret `ACCESS_TEAM_DOMAIN`（例 `https://xxx.cloudflareaccess.com`）と `ACCESS_AUD` が要る。手元（127.0.0.1）で未設定なら `local` の1人として動く。
- `src/mcp/`: エージェント向けの MCP サーバー（`POST /mcp`、Streamable HTTP の JSON 応答）。道具は `map_open`（画面を出す）・`map_show`・`map_op`（mindmap-core の操作）・`link_list`・`link_set`・`link_remove`。日付を省くと東京の今日。`index.ts` が受け答え、`tools.ts` がエージェント用の道具、`app.ts` が会話の中の画面のための道具と資源。
- `ui/mcp-app/`: Claude の会話の中に出す画面（[MCP Apps](https://claude.com/docs/connectors/building/mcp-apps/getting-started)）。道具 `map_open` が資源 `ui://daily-todo/map.html` を指し、Claude がそれを枠の中に描く。同じ `<mind-map>` を使い、保存は HTTP の代わりに画面専用の道具 `map_load`・`map_save`・`link_meta`（エージェントには見せない）で行う。ほかでの変更は 10 秒ごとに読む。`ui/build.mjs` が1ファイルの `public/assets/mcp-app.html` にまとめる（`npm run page` に含む）。紐付けの一覧は出さない。
- MCP の入口は OAuth（`@cloudflare/workers-oauth-provider`、KV `OAUTH_KV`）。許可の画面 `/authorize` は Access の内側なので、Access を通った本人だけが許可できる。`/mcp`・`/token`・`/register`・`/.well-known/*` は Access のバイパス用アプリで外に出し、`/mcp` はトークンで本人を確かめる。claude.ai には `https://daily-todo.tomoya-12.workers.dev/mcp` をカスタムコネクタとして足す。
- `cli/daily-todo.mjs`: エージェント向けの読み取り専用 CLI `daily-todo`（依存なし、Node 18 以上）。`daily-todo login` でブラウザが開き、「許可する」を押すとログインできる。中身は上の OAuth を使う手元のアプリで、127.0.0.1 の空いたポートで返事を受ける（PKCE）。トークンは `~/.config/daily-todo/credentials.json`（0600）に置き、切れたらリフレッシュトークンで取り直す。読むのは `/mcp` の `map_show`。サーバー側の変更は要らない。エージェント向けの説明は `skills/daily-todo-cli/SKILL.md`。
- 紐付け: マップの下に、ノードと Claude のプロジェクト・スレッドの紐付け（状態つき）を一覧で出す。データは `/api/links`（日付か `long` ごと、ノード ID が鍵）。書くのはエージェントで、MCP の道具 `link_list`・`link_set`・`link_remove` を使う。画面は見るだけ。
- `src/store.ts`: `DailyStore`。マップは `MindmapMaps`（`/api/mindmap/*`、マップ名 `daily-YYYY-MM-DD`）、紐付けは自前の表（`/api/links`）。
- 画面は `ui/` に置く。`ui/web`（普通の画面）と `ui/mcp-app`（Claude の会話の中の画面）は `ui/shared`（色とボタンの見た目、日付の行、日付の計算）だけを読み、互いには読まない。片方だけの見た目はそれぞれの `index.html` に書く。`public/` は `npm run page` が作るもので、直接は直さない（コミットもしない）。
- `ui/web/`: 普通の画面（ブラウザで開くページ）。`main.js` は部品をパッケージ `@t-nakatani/mindmap-element` として読み、`npm run page`（esbuild）で `public/assets/main.js` にまとめる（まとめたものはコミットしない）。dev・build・deploy は先にこれを行う。

```sh
npm install       # リポジトリのルートで（workspaces）
npm run dev       # http://127.0.0.1:4382
npm run deploy    # 個人アカウント（profile personal）の Worker daily-todo へ
```

CLI を入れる（このクローンを指すリンクを置く）:

```sh
ln -sf "$PWD/cli/daily-todo.mjs" ~/.local/bin/daily-todo
ln -sfn "$PWD/skills/daily-todo-cli" ~/.claude/skills/daily-todo-cli
daily-todo login
daily-todo map            # 今日のマップ。map long・map 2026-12-17 も使える
```
