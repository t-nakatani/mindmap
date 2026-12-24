// マップを持つ Durable Object。同じクラスを2つの役で使う。
// - 名簿 `main`: ログイン（src/auth.ts）と、アカウント・領域・共有（src/directory.ts）。手元で認証なしのときは、領域 `local` も兼ねる。
// - 領域 `space:<領域ID>`: 1人分の全マップと「今選んでいるマップ」。
// Worker が名簿に権限を尋ね（access）、領域へ渡すときに X-Mindmap-Access に結果を付ける。領域はこのヘッダだけを信じる。
//
// 名簿が受けるもの（ログインか CLI・API のトークンが要る。/api/auth/ は除く）:
// - /api/auth/...              Google ログインと、CLI のログイン（mindmap login）
// - GET    /api/spaces         開ける領域の一覧（自分のものが先頭）
// - GET    /api/shares         自分の領域を共有している相手
// - POST   /api/shares         共有する     {email}
// - DELETE /api/shares         共有をやめる {email}
// 領域が受けるもの（?space=<領域ID> で領域を選ぶ。省くと自分の領域。閲覧者は GET だけ）:
// - GET  /api/maps            マップの一覧と、今選んでいる名前
// - POST /api/maps            新しいマップを作る       {name, title, select?, replace?}
// - PATCH  /api/maps          マップの名前を変える     {name, newName}
// - PUT    /api/maps          一覧の並びを変える       {names}（書かなかったマップは後ろに名前の順）
// - DELETE /api/maps          マップを消す（最後の1つは消せない） {name}
// - PUT  /api/current         選ぶマップを変える       {name}
// - GET  /api/map[?name=]     マップの JSON と版番号（name を省くと今選んでいるもの）
// - PUT  /api/map[?name=]     マップを丸ごと置き換える {baseVersion, map}。版が古ければ 409 と最新を返す
// - GET  /api/outline[?name=][&node=][&ids=1]
//                             マップを箇条書きの文字にする。ids=1 で ID と状態つき（CLI の show）、無ければ Markdown（export）。
//                             node で1つの枝だけ（ID・完全一致の名前・経路）
// - POST /api/op[?name=]      名前・ID・経路で指した操作を当てる {op, args}
// - POST /api/import          ファイル時代のマップをまとめて入れる {maps: {名前: マップ}, current?, replace?}
// - GET  /api/ws              変更を WebSocket で流す（map / current / maps）
// - GET  /api/unfurl?url=     リンク先の題名・サイト名・説明・画像・アイコン（src/unfurl.ts）。領域ごとに覚えておく
// - GET    /api/public[?name=] マップの公開リンク {name, token}（無ければ token は null）。持ち主だけ
// - POST   /api/public[?name=] 公開リンクを作る（あればそれを返す）。リンクを知っている人は誰でも閲覧できる
// - DELETE /api/public[?name=] 公開をやめる。開いている画面は閉じる
// 公開リンクで来るもの（ログインなし。Worker が /api/p/<トークン>/… を名簿で引き、X-Mindmap-Public を付けて渡す。GET だけ）:
// - GET  /api/p/map           そのマップの JSON と版番号
// - GET  /api/p/ws            そのマップの変更だけを WebSocket で流す
// - GET  /api/p/unfurl?url=   そのマップにあるリンクの題名など（マップに無い URL は読まない）
// 書き込みは同期の SQL だけで行い、途中で await しない。だから読んでから書くまでに別の書き込みが割り込まない。
// リンクの題名を読み込む操作（add <URL> など）は、マップを読む前にページを取りに行く。
import { DurableObject } from 'cloudflare:workers';
import { cleanName, normalize, newMap, isMap, roots, cleanUrl, resolve, outline } from '../lib/map.ts';
import type { MindMap } from '../lib/map.ts';
import { applyOp, OPS, urlsToTitle } from '../lib/ops.ts';
import { unfurl, privateHost } from './unfurl.ts';
import type { LinkMeta } from './unfurl.ts';
import { Auth, ownerEmail, sameOrigin } from './auth.ts';
import { Directory, LOCAL_SPACE, cleanEmail, newToken, TOKEN_RE } from './directory.ts';
import type { Role, SpaceInfo } from './directory.ts';
import type { OpArgs } from '../lib/ops.ts';

export const ACCESS_HEADER = 'X-Mindmap-Access';
export const PUBLIC_HEADER = 'X-Mindmap-Public';
export interface Access { spaceId: string; accountId: string; role: Role }
export type AccessResult = (Access & { via: 'session' | 'token' | 'local' }) | { status: number; error: string };
/** 名前の Durable Object。`main` か、領域 ID のもの（手元の local は main）。設定から推論される型には RPC が載らないので、ここで付ける。 */
export function storeStub(env: Env, name: { space: string } | 'main'): DurableObjectStub<MindmapStore> {
  const objectName = name === 'main' || name.space === LOCAL_SPACE ? 'main' : `space:${name.space}`;
  return env.STORE.get(env.STORE.idFromName(objectName)) as unknown as DurableObjectStub<MindmapStore>;
}

export interface MapInfo { name: string; title: string; roots: number; version: number; updatedAt: string }
type MapRow = { name: string; data: string; version: number; title: string; roots: number; updated_at: string; position: number | null };

class HttpError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status; this.body = body;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export class MindmapStore extends DurableObject<Env> {
  sql: SqlStorage;
  #dir: Directory | null = null;
  #auth: Auth | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS maps (
      name TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL,
      title TEXT NOT NULL, roots INTEGER NOT NULL, updated_at TEXT NOT NULL)`);
    // 一覧の並び。NULL のマップは並べたものの後ろに名前の順で続く
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('maps') WHERE name = 'position'").toArray().length) {
      this.sql.exec('ALTER TABLE maps ADD COLUMN position INTEGER');
    }
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS links (url TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at INTEGER NOT NULL)');
    // 公開しているマップ。名簿にはトークン → 領域の索引だけを置き、どのマップかはここで決める
    this.sql.exec('CREATE TABLE IF NOT EXISTS public_links (name TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)');
    // ブラウザが接続を保つために送る ping には、DO を起こさずに pong を返す
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  // 名簿の表は `main` でだけ作る
  get dir(): Directory { return this.#dir ??= new Directory(this.sql); }
  get auth(): Auth { return this.#auth ??= new Auth(this.sql, this.env, this.dir); }
  space(spaceId: string) { return storeStub(this.env, { space: spaceId }); }

  // ---------- 名簿（main） ----------

  /** Worker から呼ぶ。リクエストの主と、?space= の領域への権限を確かめる。 */
  async access(url: string, cookie: string, authorization: string, spaceParam: string): Promise<AccessResult> {
    const headers = new Headers();
    if (cookie) headers.set('Cookie', cookie);
    if (authorization) headers.set('Authorization', authorization);
    const who = await this.auth.who(new Request(url, { headers }));
    if (!who) return { status: 401, error: 'ログインしていません。ブラウザは Google でログインし、CLI は mindmap login を実行してください' };
    if (who.via === 'local') {
      if (spaceParam && spaceParam !== LOCAL_SPACE) return { status: 404, error: `領域「${spaceParam}」はありません（手元の認証なしでは local だけ）` };
      return { spaceId: LOCAL_SPACE, accountId: who.accountId, role: 'owner', via: who.via };
    }
    const own = await this.ownSpace(who.accountId, who.email);
    if ('error' in own) return own;
    const spaceId = spaceParam || own.spaceId;
    const role = this.dir.role(spaceId, who.accountId);
    if (!role) return { status: 404, error: `領域「${spaceId}」がないか、共有されていません。spaces で一覧を見てください` };
    await this.dir.seeding.get(spaceId);
    return { spaceId, accountId: who.accountId, role, via: who.via };
  }
  /** 自分の領域。無ければ作る。OWNER_EMAIL の人なら、領域を分ける前のマップをそこへ写す。 */
  async ownSpace(accountId: string, email: string): Promise<{ spaceId: string } | { status: number; error: string }> {
    const spaceId = this.dir.ensureOwnSpace(accountId);
    if (this.dir.legacyPending()) {
      const owner = ownerEmail(this.env);
      if (!owner) return { status: 503, error: '既存のマップの持ち主が決まっていません。Worker の secret OWNER_EMAIL を設定してください' };
      if (owner === email && !this.dir.seeding.has(spaceId)) {
        const rows = this.dir.legacyRows(), current = this.dir.legacyCurrent();
        const job = this.space(spaceId).seed(rows, current)
          .then(() => this.dir.markLegacyMoved(spaceId))
          .finally(() => this.dir.seeding.delete(spaceId));
        this.dir.seeding.set(spaceId, job);
      }
    }
    await this.dir.seeding.get(spaceId);
    return { spaceId };
  }

  async directoryRoute(request: Request, url: URL): Promise<Response> {
    const who = await this.auth.who(request);
    if (!who) return json(401, { error: 'ログインしていません。ブラウザは Google でログインし、CLI は mindmap login を実行してください' });
    if (who.via === 'session' && !sameOrigin(request)) return json(403, { error: '別のサイトからの書き込みは受けません' });
    if (who.via === 'local') {
      if (url.pathname === '/api/spaces') {
        const spaces: SpaceInfo[] = [{ id: LOCAL_SPACE, owner: 'local', role: 'owner' }];
        return json(200, { accountId: who.accountId, email: who.email, own: LOCAL_SPACE, spaces });
      }
      throw new HttpError(400, '手元の認証なしでは共有できません。Google ログインを設定してください');
    }
    const own = await this.ownSpace(who.accountId, who.email);
    if ('error' in own) return json(own.status, { error: own.error });
    if (url.pathname === '/api/spaces' && request.method === 'GET') {
      return json(200, { accountId: who.accountId, email: who.email, own: own.spaceId, spaces: this.dir.spaces(who.accountId) });
    }
    if (url.pathname === '/api/shares') {
      if (request.method === 'GET') return json(200, { space: own.spaceId, shares: this.dir.shares(own.spaceId) });
      const body = await readJson(request);
      let email: string;
      try { email = cleanEmail(body.email); } catch (e) { throw new HttpError(400, (e as Error).message); }
      if (request.method === 'POST') {
        if (email === who.email) throw new HttpError(400, '自分には共有できません');
        this.dir.share(own.spaceId, this.dir.ensureAccountByEmail(email).id);
        return json(200, { ok: true, space: own.spaceId, shares: this.dir.shares(own.spaceId) });
      }
      if (request.method === 'DELETE') {
        const account = this.dir.accountByEmail(email);
        if (!account || !this.dir.unshare(own.spaceId, account.id)) throw new HttpError(404, `${email} には共有していません`);
        await this.space(own.spaceId).revoke(account.id);
        return json(200, { ok: true, space: own.spaceId, shares: this.dir.shares(own.spaceId) });
      }
    }
    throw new HttpError(404, 'not found');
  }

  // ---------- 公開リンクの索引（名簿 main の RPC） ----------

  async publicSpace(token: string): Promise<string | null> { return TOKEN_RE.test(token) ? this.dir.publicSpace(token) : null; }
  async addPublic(token: string, spaceId: string) { this.dir.addPublic(token, spaceId); }
  async removePublic(token: string) { this.dir.removePublic(token); }

  // ---------- 領域から名簿へ（RPC） ----------

  /** 領域を分ける前のマップを入れる。同じ名前があれば残す。 */
  async seed(rows: { name: string; data: string; version: number }[], current: string | null) {
    for (const r of rows) {
      if (this.row(r.name)) continue;
      const map = normalize(JSON.parse(r.data));
      this.write(r.name, map, r.version - 1);
    }
    if (current && this.row(current) && !this.sql.exec("SELECT 1 FROM meta WHERE key = 'current'").toArray().length) {
      this.setMeta('current', current);
    }
    this.broadcastMaps();
  }
  /** 共有をやめた人の接続を閉じる。閉じる知らせが届かないこともあるので、先に revoked を送る。 */
  async revoke(accountId: string) {
    for (const ws of this.ctx.getWebSockets(`account:${accountId}`)) {
      try { ws.send(JSON.stringify({ type: 'revoked' })); ws.close(4003, 'revoked'); } catch { /* もう閉じている */ }
    }
  }

  // ---------- 読み書き ----------

  row(name: string): MapRow | null {
    return this.sql.exec<MapRow>('SELECT * FROM maps WHERE name = ?', name).toArray()[0] ?? null;
  }
  read(name: string): { map: MindMap; version: number } | null {
    const r = this.row(name);
    return r ? { map: normalize(JSON.parse(r.data)), version: r.version } : null;
  }
  list(): MapInfo[] {
    return this.sql.exec<MapRow>('SELECT name, title, roots, version, updated_at, position FROM maps').toArray()
      .sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity) || a.name.localeCompare(b.name, 'ja'))
      .map(r => ({ name: r.name, title: r.title, roots: r.roots, version: r.version, updatedAt: r.updated_at }));
  }
  /** 一覧をこの順に並べる。書かれなかったマップは後ろに名前の順で続く。 */
  reorder(names: unknown): void {
    if (!Array.isArray(names)) throw new HttpError(400, 'names（マップ名の並び）が必要です');
    const order = names.map(n => cleanName(n));
    if (new Set(order).size !== order.length) throw new HttpError(400, '同じマップ名が2回あります');
    for (const n of order) if (!this.row(n)) throw new HttpError(404, `マップ「${n}」がありません`);
    this.sql.exec('UPDATE maps SET position = NULL');
    order.forEach((n, i) => this.sql.exec('UPDATE maps SET position = ? WHERE name = ?', i, n));
    this.broadcastMaps();
  }
  /** 書いて版を1つ上げ、つながっている画面に配る。新しい版を返す。 */
  write(name: string, map: MindMap, prevVersion: number): number {
    normalize(map);
    const version = prevVersion + 1;
    const rs = roots(map);
    this.sql.exec(`INSERT INTO maps (name, data, version, title, roots, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET data = excluded.data, version = excluded.version, title = excluded.title,
        roots = excluded.roots, updated_at = excluded.updated_at`,
      name, JSON.stringify(map), version, rs.map(r => r.text).join(' / '), rs.length, new Date().toISOString());
    this.broadcast({ type: 'map', name, version, map });
    this.broadcastPublic(name, { type: 'map', name, version, map });
    this.broadcastMaps();
    return version;
  }

  /** 今選んでいるマップ名。未設定か消えていれば、map → 一覧の先頭 の順で決めて書き留める。無ければ null。 */
  current(): string | null {
    const n = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'current'").toArray()[0]?.value;
    if (n && this.row(n)) return n;
    const all = this.list();
    const pick = this.row('map') ? 'map' : (all[0]?.name ?? null);
    if (pick) this.setMeta('current', pick);
    return pick;
  }
  setMeta(key: string, value: string) {
    this.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
  setCurrent(name: string): string {
    const n = cleanName(name);
    if (!this.row(n)) throw new HttpError(404, `マップ「${n}」がありません。maps で一覧を見てください`);
    const before = this.current();
    this.setMeta('current', n);
    if (before !== n) this.broadcast({ type: 'current', name: n });
    return n;
  }
  /** マップが1つも無ければ「map」を作って選ぶ。 */
  ensureAny(): string {
    const cur = this.current();
    if (cur) return cur;
    this.write('map', newMap('中心テーマ'), 0);
    return this.setCurrent('map');
  }
  /** ?name= の名前。省けば今選んでいるもの。 */
  target(url: URL): string {
    const q = url.searchParams.get('name');
    return q ? cleanName(q) : this.ensureAny();
  }

  // ---------- 公開リンク（領域） ----------

  publicToken(name: string): string | null {
    return this.sql.exec<{ token: string }>('SELECT token FROM public_links WHERE name = ?', name).toArray()[0]?.token ?? null;
  }
  publicName(token: string): string | null {
    return this.sql.exec<{ name: string }>('SELECT name FROM public_links WHERE token = ?', token).toArray()[0]?.name ?? null;
  }
  /** 名簿の索引。手元の認証なしでは、この Durable Object 自身が名簿。 */
  index(spaceId: string): { add(t: string, s: string): Promise<void>; remove(t: string): Promise<void> } {
    if (spaceId === LOCAL_SPACE) return { add: async (t, s) => this.dir.addPublic(t, s), remove: async t => this.dir.removePublic(t) };
    const main = storeStub(this.env, 'main');
    return { add: (t, s) => main.addPublic(t, s), remove: t => main.removePublic(t) };
  }
  async publish(name: string, spaceId: string): Promise<string> {
    if (!this.row(name)) throw new HttpError(404, `マップ「${name}」がありません`);
    const had = this.publicToken(name);
    if (had) return had;
    const token = newToken();
    // 索引を先に書く。領域だけに残ると、引けないリンクになる
    await this.index(spaceId).add(token, spaceId);
    const raced = this.publicToken(name);
    if (raced) { await this.index(spaceId).remove(token); return raced; }
    this.sql.exec('INSERT INTO public_links (name, token, created_at) VALUES (?, ?, ?)', name, token, Date.now());
    return token;
  }
  /** 公開をやめる。領域の行を先に消すので、索引が残っても開けない。 */
  async unpublish(name: string, spaceId: string): Promise<boolean> {
    const token = this.publicToken(name);
    if (!token) return false;
    this.sql.exec('DELETE FROM public_links WHERE name = ?', name);
    this.closePublic(token);
    await this.index(spaceId).remove(token);
    return true;
  }
  closePublic(token: string) {
    for (const ws of this.ctx.getWebSockets(`pub:${token}`)) {
      try { ws.send(JSON.stringify({ type: 'revoked' })); ws.close(4004, 'unpublished'); } catch { /* もう閉じている */ }
    }
  }
  /** 公開リンクで来たもの。GET だけで、そのマップのほかは見せない。 */
  async publicRoute(request: Request, url: URL, token: string): Promise<Response> {
    const name = TOKEN_RE.test(token) ? this.publicName(token) : null;
    if (!name) return json(404, { error: 'このリンクは無効です。公開をやめたか、マップが消されました' });
    if (request.method !== 'GET') return json(403, { error: '公開リンクは閲覧のみです' });
    if (url.pathname === '/api/p/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'WebSocket で接続してください' });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ['public', `pub:${token}`]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const got = this.read(name);
    if (!got) return json(404, { error: 'このリンクは無効です。マップが消されました' });
    if (url.pathname === '/api/p/map') return json(200, { ...got.map, name, version: got.version });
    if (url.pathname === '/api/p/unfurl') {
      const target = cleanUrl(url.searchParams.get('url'));
      // 誰でも呼べるので、マップに付いているリンクだけを読む（任意の URL を取りに行かせない）
      if (!target || !got.map.nodes.some(n => n.url === target)) return json(404, { error: 'このマップのリンクではありません' });
      const spaceId = request.headers.get(PUBLIC_HEADER + '-Space') || '';
      return json(200, await this.linkMeta(target, spaceId));
    }
    return json(404, { error: 'not found' });
  }

  // ---------- リンク ----------

  /** リンク先の題名など。読めたものは 1 週間、読めなかったものは 1 時間とっておく。
   * 手元やネットワーク内のアドレスは、手元の開発（領域 local）でだけ取りに行く。 */
  async linkMeta(url: string, spaceId: string): Promise<LinkMeta> {
    const row = this.sql.exec<{ data: string; fetched_at: number }>('SELECT data, fetched_at FROM links WHERE url = ?', url).toArray()[0];
    if (row) {
      const meta = JSON.parse(row.data) as LinkMeta;
      if (Date.now() - row.fetched_at < (meta.ok ? 7 * 86400e3 : 3600e3)) return meta;
    }
    if (privateHost(url) && spaceId !== LOCAL_SPACE) throw new HttpError(400, `手元やネットワーク内のアドレスは読み込めません: ${url}`);
    const meta = await unfurl(url);
    this.sql.exec(`INSERT INTO links (url, data, fetched_at) VALUES (?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`, url, JSON.stringify(meta), Date.now());
    return meta;
  }
  /** 操作の前に、文字の空くリンクの題名をまとめて読み込む。読めなければ入れない（ドメインになる）。 */
  async titlesFor(op: string, args: OpArgs, spaceId: string): Promise<Record<string, string>> {
    const titles: Record<string, string> = {};
    await Promise.all(urlsToTitle(op, args).map(async u => {
      try { const m = await this.linkMeta(u, spaceId); if (m.ok) titles[u] = m.title; } catch { /* ドメインのままにする */ }
    }));
    return titles;
  }

  // ---------- 配信 ----------

  /** 領域の画面（持ち主と共有された人）に配る。公開リンクの画面には配らない（ほかのマップが見えてしまう）。 */
  broadcast(msg: unknown) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (this.ctx.getTags(ws).includes('public')) continue;
      try { ws.send(text); } catch { /* 切れた接続は close で片付く */ }
    }
  }
  /** 公開しているマップなら、その公開リンクの画面にも新しい版を配る。 */
  broadcastPublic(name: string, msg: unknown) {
    const token = this.publicToken(name);
    if (!token) return;
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets(`pub:${token}`)) {
      try { ws.send(text); } catch { /* 切れた接続は close で片付く */ }
    }
  }
  broadcastMaps() { this.broadcast({ type: 'maps', current: this.current(), maps: this.list() }); }

  async webSocketMessage() { /* 画面からは ping しか来ない（自動で pong を返す） */ }
  async webSocketClose(ws: WebSocket, code: number) { try { ws.close(code, 'closed'); } catch { /* もう閉じている */ } }

  // ---------- HTTP ----------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/auth/')) return (await this.auth.route(request)) ?? json(404, { error: 'not found' });
      if (url.pathname === '/api/spaces' || url.pathname === '/api/shares') return await this.directoryRoute(request, url);
      const publicToken = request.headers.get(PUBLIC_HEADER);
      if (publicToken !== null) return await this.publicRoute(request, url, publicToken);
      const access = readAccess(request);
      if (!access) return json(403, { error: '領域への権限がありません' });
      if (url.pathname === '/api/ws') {
        if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'WebSocket で接続してください' });
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1], [`account:${access.accountId}`]);
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (access.role !== 'owner' && request.method !== 'GET') {
        return json(403, { error: 'この領域は閲覧のみです。書き込めるのは持ち主だけです' });
      }
      if (url.pathname === '/api/public') {
        if (access.role !== 'owner') throw new HttpError(403, '公開リンクを扱えるのは持ち主だけです');
        const name = this.target(url);
        if (request.method === 'POST') return json(200, { ok: true, name, token: await this.publish(name, access.spaceId) });
        if (request.method === 'DELETE') {
          if (!await this.unpublish(name, access.spaceId)) throw new HttpError(404, `マップ「${name}」は公開していません`);
          return json(200, { ok: true, name, token: null });
        }
        if (request.method === 'GET') return json(200, { name, token: this.publicToken(name) });
      }
      if (url.pathname === '/api/unfurl' && request.method === 'GET') {
        const target = cleanUrl(url.searchParams.get('url'));
        if (!target) throw new HttpError(400, 'url（http か https）が必要です');
        return json(200, await this.linkMeta(target, access.spaceId));
      }
      // 本文は先に読み切る。リンクの題名もここで読み込んでおく。ここから先は await しない
      const body = request.method === 'GET' ? {} : await readJson(request);
      if (url.pathname === '/api/op' && body.args && typeof body.args === 'object') {
        body.args.titles = await this.titlesFor(String(body.op || ''), body.args, access.spaceId);
      }
      return this.route(request.method, url, body);
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, ...e.body });
      return json(400, { error: String((e as Error).message || e) });
    }
  }

  route(method: string, url: URL, body: Record<string, any>): Response {
    const p = url.pathname;
    if (p === '/api/maps' && method === 'GET') {
      return json(200, { current: this.current(), maps: this.list() });
    }
    if (p === '/api/maps' && method === 'POST') {
      const name = cleanName(body.name);
      const prev = this.row(name);
      if (prev && !body.replace) throw new HttpError(409, `マップ「${name}」はもうあります。別の名前にするか、作り直すなら --replace を付けてください`);
      const map = newMap(String(body.title || name));
      const version = this.write(name, map, prev?.version ?? 0);
      if (body.select) this.setCurrent(name);
      return json(200, { ok: true, name, version, root: map.nodes[0], current: this.current() });
    }
    if (p === '/api/maps' && method === 'PATCH') {
      const name = cleanName(body.name), newName = cleanName(body.newName);
      if (!this.row(name)) throw new HttpError(404, `マップ「${name}」がありません`);
      if (name === newName) return json(200, { ok: true, name, current: this.current() });
      if (this.row(newName)) throw new HttpError(409, `マップ「${newName}」はもうあります。別の名前にしてください`);
      const wasCurrent = this.current() === name;
      this.sql.exec('UPDATE maps SET name = ? WHERE name = ?', newName, name);
      // 公開リンクは名前が変わっても同じ URL のまま
      this.sql.exec('UPDATE public_links SET name = ? WHERE name = ?', newName, name);
      if (wasCurrent) this.setMeta('current', newName);
      // 開いている画面は、名前だけを付け替えて開いたままにする
      this.broadcast({ type: 'renamed', from: name, to: newName });
      this.broadcastMaps();
      return json(200, { ok: true, name: newName, current: this.current() });
    }
    if (p === '/api/maps' && method === 'PUT') {
      this.reorder(body.names);
      return json(200, { ok: true, maps: this.list() });
    }
    if (p === '/api/maps' && method === 'DELETE') {
      const name = cleanName(body.name);
      if (!this.row(name)) throw new HttpError(404, `マップ「${name}」がありません`);
      if (this.list().length <= 1) throw new HttpError(400, '最後のマップは消せません');
      const wasCurrent = this.current() === name;
      this.sql.exec('DELETE FROM maps WHERE name = ?', name);
      // 公開リンクも閉じる。名簿の索引は残るが、領域で引けないので開けない（同期のまま済ませるため）
      const token = this.publicToken(name);
      if (token) { this.sql.exec('DELETE FROM public_links WHERE name = ?', name); this.closePublic(token); }
      // 選んでいたマップを消したら、一覧の先頭（map があればそれ）を選び直す
      const cur = this.current();
      this.broadcast({ type: 'deleted', name, current: cur });
      if (wasCurrent && cur) this.broadcast({ type: 'current', name: cur });
      this.broadcastMaps();
      return json(200, { ok: true, name, current: cur });
    }
    if (p === '/api/current' && method === 'PUT') {
      return json(200, { ok: true, name: this.setCurrent(body.name) });
    }
    if (p === '/api/map' && method === 'GET') {
      const name = this.target(url);
      const got = this.read(name);
      if (!got) throw new HttpError(404, `マップ「${name}」がありません。maps で一覧を見るか、new <題名> --map ${name} で作ってください`);
      return json(200, { ...got.map, name, version: got.version });
    }
    if (p === '/api/outline' && method === 'GET') {
      const name = this.target(url);
      const got = this.read(name);
      if (!got) throw new HttpError(404, `マップ「${name}」がありません。maps で一覧を見るか、new <題名> --map ${name} で作ってください`);
      const ref = url.searchParams.get('node');
      const text = outline(got.map, { withIds: url.searchParams.get('ids') === '1', from: ref ? resolve(got.map, ref) : null });
      return json(200, { name, version: got.version, text });
    }
    if (p === '/api/map' && method === 'PUT') {
      const name = this.target(url);
      const map = body.map;
      if (!isMap(map)) throw new HttpError(400, '中心ノードを含む nodes が必要です');
      if (typeof body.baseVersion !== 'number') throw new HttpError(400, 'baseVersion（読み込んだときの版番号）が必要です');
      const cur = this.read(name);
      const curVersion = cur?.version ?? 0;
      if (body.baseVersion !== curVersion) {
        throw new HttpError(409, `マップ「${name}」は別の場所で更新されています（版 ${curVersion}）`, { name, version: curVersion, map: cur?.map ?? null });
      }
      const version = this.write(name, map, curVersion);
      return json(200, { ok: true, name, version });
    }
    if (p === '/api/op' && method === 'POST') {
      const name = this.target(url);
      const op = String(body.op || '');
      if (!(OPS as readonly string[]).includes(op)) throw new HttpError(400, `知らない操作です: ${op}`);
      const args: OpArgs = body.args || {};
      const cur = this.read(name);
      if (!cur && !(op === 'import' && args.replace)) {
        throw new HttpError(404, `マップ「${name}」がありません。maps で一覧を見るか、new <題名> --map ${name} で作ってください`);
      }
      const res = applyOp(cur?.map ?? null, op, args);
      const map = res.map ?? cur!.map;
      const version = this.write(name, map, cur?.version ?? 0);
      return json(200, { ok: true, name, version, message: res.message, id: res.id });
    }
    if (p === '/api/import' && method === 'POST') {
      const maps = body.maps;
      if (!maps || typeof maps !== 'object') throw new HttpError(400, 'maps（名前 → マップ）が必要です');
      const hadCurrent = !!this.current();
      const added: string[] = [], replaced: string[] = [], skipped: string[] = [];
      for (const [raw, given] of Object.entries(maps)) {
        const name = cleanName(raw);
        // ファイル時代の古い形（rootId など）もここで直す。CLI はファイルを読んだまま送る
        const map = given && typeof given === 'object' ? normalize(given as MindMap) : given;
        if (!isMap(map)) throw new HttpError(400, `マップ「${name}」の形が正しくありません`);
        const prev = this.row(name);
        if (prev && !body.replace) { skipped.push(name); continue; }
        this.write(name, map, prev?.version ?? 0);
        (prev ? replaced : added).push(name);
      }
      if (body.current && this.row(cleanName(body.current)) && (body.replace || !hadCurrent)) this.setCurrent(body.current);
      return json(200, { ok: true, added, replaced, skipped, current: this.current() });
    }
    throw new HttpError(404, 'not found');
  }
}

function readAccess(request: Request): Access | null {
  const raw = request.headers.get(ACCESS_HEADER);
  if (!raw) return null;
  try {
    const a = JSON.parse(raw);
    return typeof a.spaceId === 'string' && typeof a.accountId === 'string' && (a.role === 'owner' || a.role === 'viewer') ? a : null;
  } catch { return null; }
}

async function readJson(request: Request): Promise<Record<string, any>> {
  const text = await request.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HttpError(400, '本文が JSON ではありません'); }
}
