// ログイン。ブラウザは Google の OpenID Connect（PKCE・state・nonce）でログインし、
// 署名を確かめた ID トークンの確認済みメールアドレスなら、誰でもセッションを作る。初めてのログインでアカウントができる。
// セッションは Google の sub に結び付けたアカウント（src/directory.ts）を指す。cookie は乱数で、Durable Object の
// SQLite にはそのハッシュだけを置く。CLI は `mindmap login` でもらった自分のトークンを Authorization: Bearer に付け、許可した人として動く
// （下の「CLI のログイン」）。API_TOKEN（Worker の secret）を付けたときは OWNER_EMAIL の人として動く。
// 手元（localhost）では、GOOGLE_CLIENT_ID が無ければ認証なしで通す。
//
// CLI のログイン（OAuth の認可コード + PKCE の形。返事は CLI が 127.0.0.1 の空きポートで受ける）:
// 1. CLI がブラウザで /?cli_login=1&redirect_uri=…&state=…&code_challenge=…&device=… を開く。ページ（public/index.html）が許可を求める
// 2. 「許可する」で POST /api/auth/cli/authorize（ブラウザのセッションだけ）。1回きりのコードを作り、CLI へ戻る URL を返す
// 3. CLI が POST /api/auth/cli/token でコードと code_verifier をトークンに替える
// POST /api/auth/cli/revoke はトークンを失効させる（{all: true} でその人の CLI のトークンをすべて）。
import type { Directory } from './directory.ts';
const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs';
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const SESSION_COOKIE = 'mindmap_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
const CLI_CODE_MAX_AGE_MS = 2 * 60 * 1000;
const DAY_MS = 86400e3;
/** CLI のトークンは、最後に使ってからこの日数で切れる。 */
const CLI_TOKEN_IDLE_MS = 90 * DAY_MS;
const CLI_TOKEN_PREFIX = 'mmc_';
/** Google ログインのあとに戻してよい先。許可の画面だけ（ほかのサイトへは飛ばさない）。 */
const CLI_LOGIN_PAGE = '/?cli_login=1&';

export type Who = { accountId: string; email: string; via: 'session' | 'token' | 'local' };

function clean(v: unknown): string { return typeof v === 'string' ? v.trim() : ''; }

function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
async function sha256(value: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
function randomToken(bytes: number): string { return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes))); }

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('Cookie') || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}
function cookie(request: Request, value: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}
/** `ALLOWED_EMAILS` を小文字の集合にする。ログインの許可には使わず、`ownerEmail` の控えにだけ使う。 */
export function allowedEmails(env: Env): Set<string> {
  return new Set(clean(env.ALLOWED_EMAILS).split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
}
/** API トークンが動く人で、既存マップの移し先。OWNER_EMAIL が無く、ALLOWED_EMAILS が1人だけならその人。決まらなければ空。 */
export function ownerEmail(env: Env): string {
  const set = clean(env.OWNER_EMAIL).toLowerCase();
  if (set) return set;
  const allowed = [...allowedEmails(env)];
  return allowed.length === 1 ? allowed[0] : '';
}
function googleConfigured(env: Env): boolean { return !!(clean(env.GOOGLE_CLIENT_ID) && clean(env.GOOGLE_CLIENT_SECRET)); }
function redirectUri(request: Request): string { return new URL('/api/auth/google/callback', request.url).toString(); }

/** 認証を求めるか。手元で Google の設定が無いときだけ求めない。 */
export function authRequired(request: Request, env: Env): boolean {
  return !(LOCAL_HOSTNAMES.has(new URL(request.url).hostname) && !clean(env.GOOGLE_CLIENT_ID));
}

/** cookie で認証したときに、別のサイトから送られた書き込みでないか。 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (origin) return origin === new URL(request.url).origin;
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  return request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

export class Auth {
  sql: SqlStorage;
  env: Env;
  dir: Directory;

  constructor(sql: SqlStorage, env: Env, dir: Directory) {
    this.sql = sql; this.env = env; this.dir = dir;
    // メールアドレスを持っていた頃のセッション表は使わない（一度ログインし直してもらう）
    sql.exec('DROP TABLE IF EXISTS sessions');
    sql.exec('CREATE TABLE IF NOT EXISTS account_sessions (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires_at INTEGER NOT NULL)');
    sql.exec(`CREATE TABLE IF NOT EXISTS oauth_states (hash TEXT PRIMARY KEY, code_verifier TEXT NOT NULL, nonce TEXT NOT NULL,
      expires_at INTEGER NOT NULL)`);
    if (!sql.exec("SELECT 1 FROM pragma_table_info('oauth_states') WHERE name = 'next'").toArray().length) {
      sql.exec("ALTER TABLE oauth_states ADD COLUMN next TEXT NOT NULL DEFAULT ''");
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS cli_codes (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, code_challenge TEXT NOT NULL,
      redirect_uri TEXT NOT NULL, device TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS cli_tokens (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, device TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
  }

  /** リクエストの主。認証できなければ null。 */
  async who(request: Request): Promise<Who | null> {
    if (!authRequired(request, this.env)) return { accountId: 'local', email: 'local', via: 'local' };
    const bearer = (request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/)?.[1];
    if (bearer?.startsWith(CLI_TOKEN_PREFIX)) return this.cliWho(await sha256(bearer));
    if (bearer) {
      const expected = clean(this.env.API_TOKEN), owner = ownerEmail(this.env);
      if (!expected || !owner || await sha256(bearer) !== await sha256(expected)) return null;
      return { accountId: this.dir.ensureAccountByEmail(owner).id, email: owner, via: 'token' };
    }
    const token = readCookie(request, SESSION_COOKIE);
    if (!token) return null;
    const row = this.sql.exec<{ account_id: string; email: string | null }>(`SELECT s.account_id, a.email FROM account_sessions s
      JOIN accounts a ON a.id = s.account_id WHERE s.hash = ? AND s.expires_at > ?`, await sha256(token), Date.now()).toArray()[0];
    // アドレスを別の Google アカウントに付け替えられた人は email が空になるので、そのセッションは通さない
    return row?.email ? { accountId: row.account_id, email: row.email, via: 'session' } : null;
  }

  /** /api/auth/ の下を受ける。該当しなければ null。 */
  async route(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case '/api/auth/me': {
        const who = await this.who(request);
        return Response.json({ authenticated: !!who, email: who?.email ?? null, accountId: who?.accountId ?? null, google: googleConfigured(this.env) },
          { headers: { 'Cache-Control': 'no-store' } });
      }
      case '/api/auth/google/start': return this.start(request);
      case '/api/auth/google/callback': return this.finish(request);
      case '/api/auth/cli/authorize': return this.cliAuthorize(request);
      case '/api/auth/cli/token': return this.cliToken(request);
      case '/api/auth/cli/revoke': return this.cliRevoke(request);
      case '/api/auth/logout': {
        if (request.method !== 'POST' || !sameOrigin(request)) return Response.json({ error: 'POST で同じサイトから送ってください' }, { status: 403 });
        const token = readCookie(request, SESSION_COOKIE);
        if (token) this.sql.exec('DELETE FROM account_sessions WHERE hash = ?', await sha256(token));
        return Response.json({ ok: true }, { headers: { 'Set-Cookie': cookie(request, '', 0) } });
      }
    }
    return null;
  }

  // ---------- CLI のログイン ----------

  /** CLI のトークンの主。使うたびに期限を延ばす（書き込みを減らすため、1日に1回まで）。 */
  cliWho(hash: string): Who | null {
    const now = Date.now();
    const row = this.sql.exec<{ account_id: string; email: string | null; expires_at: number }>(`SELECT t.account_id, t.expires_at, a.email
      FROM cli_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.hash = ? AND t.expires_at > ?`, hash, now).toArray()[0];
    if (!row?.email) return null;
    if (row.expires_at < now + CLI_TOKEN_IDLE_MS - DAY_MS) {
      this.sql.exec('UPDATE cli_tokens SET expires_at = ? WHERE hash = ?', now + CLI_TOKEN_IDLE_MS, hash);
    }
    return { accountId: row.account_id, email: row.email, via: 'token' };
  }

  /** 許可の画面の「許可する」「許可しない」。CLI へ戻る URL を返す。ブラウザでログインしている本人だけが押せる。 */
  async cliAuthorize(request: Request): Promise<Response> {
    if (request.method !== 'POST' || !sameOrigin(request)) return fail(403, 'POST で同じサイトから送ってください');
    const who = await this.who(request);
    if (who?.via !== 'session') return fail(401, 'ブラウザで Google でログインしてください');
    const body = await readBody(request);
    const redirect = clean(body.redirect_uri), state = clean(body.state), challenge = clean(body.code_challenge);
    // 戻り先はこのコンピューターの CLI だけ。ほかの場所へコードを渡さない
    const port = Number(redirect.match(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/callback$/)?.[1]);
    if (!(port >= 1 && port <= 65535) || !/^[\w-]{16,128}$/.test(state) || !/^[\w-]{43}$/.test(challenge)) {
      return fail(400, 'ログインの情報が正しくありません。mindmap login をもう一度実行してください');
    }
    const target = new URL(redirect);
    target.searchParams.set('state', state);
    if (body.allow !== true) {
      target.searchParams.set('error', 'access_denied');
    } else {
      const code = randomToken(32), hash = await sha256(code), now = Date.now();
      this.sql.exec('DELETE FROM cli_codes WHERE expires_at <= ?', now);
      this.sql.exec('INSERT INTO cli_codes (hash, account_id, code_challenge, redirect_uri, device, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        hash, who.accountId, challenge, redirect, clean(body.device).slice(0, 64), now + CLI_CODE_MAX_AGE_MS);
      target.searchParams.set('code', code);
    }
    return Response.json({ redirect: target.toString() }, { headers: { 'Cache-Control': 'no-store' } });
  }

  /** CLI がコードをトークンに替える。コードは、合っていてもいなくても1回で使えなくなる。 */
  async cliToken(request: Request): Promise<Response> {
    if (request.method !== 'POST') return fail(405, 'POST で送ってください');
    const body = await readBody(request);
    const codeHash = await sha256(clean(body.code)), challenge = await sha256(clean(body.code_verifier));
    const token = CLI_TOKEN_PREFIX + randomToken(32), tokenHash = await sha256(token);
    const now = Date.now();
    const row = this.sql.exec<{ account_id: string; code_challenge: string; redirect_uri: string; device: string; expires_at: number }>(
      'SELECT account_id, code_challenge, redirect_uri, device, expires_at FROM cli_codes WHERE hash = ?', codeHash).toArray()[0];
    this.sql.exec('DELETE FROM cli_codes WHERE hash = ?', codeHash);
    const email = row && this.dir.account(row.account_id)?.email;
    if (!row || !email || row.expires_at <= now || row.code_challenge !== challenge || row.redirect_uri !== clean(body.redirect_uri)) {
      return fail(400, 'ログインの期限が切れたか、もう使われています。mindmap login をもう一度実行してください');
    }
    this.sql.exec('DELETE FROM cli_tokens WHERE expires_at <= ?', now);
    this.sql.exec('INSERT INTO cli_tokens (hash, account_id, device, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      tokenHash, row.account_id, row.device, now, now + CLI_TOKEN_IDLE_MS);
    return Response.json({ token, email }, { headers: { 'Cache-Control': 'no-store' } });
  }

  /** 付けてきた CLI のトークンを失効させる。{all: true} なら、その人の CLI のトークンをすべて。 */
  async cliRevoke(request: Request): Promise<Response> {
    if (request.method !== 'POST') return fail(405, 'POST で送ってください');
    const bearer = (request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/)?.[1] ?? '';
    const { all } = await readBody(request);
    const hash = await sha256(bearer);
    const who = this.cliWho(hash);
    if (!who) return fail(401, 'mindmap login のトークンではないか、もう使えません');
    const gone = all === true ? this.sql.exec('DELETE FROM cli_tokens WHERE account_id = ?', who.accountId)
      : this.sql.exec('DELETE FROM cli_tokens WHERE hash = ?', hash);
    return Response.json({ ok: true, revoked: gone.rowsWritten });
  }

  // ---------- Google ログイン ----------

  async start(request: Request): Promise<Response> {
    if (!googleConfigured(this.env)) return Response.json({ error: 'Google ログインの設定がありません' }, { status: 503 });
    const wanted = new URL(request.url).searchParams.get('next') || '';
    const next = wanted.startsWith(CLI_LOGIN_PAGE) && wanted.length <= 1000 ? wanted : '';
    const state = randomToken(32), codeVerifier = randomToken(48), nonce = randomToken(32);
    const now = Date.now();
    this.sql.exec('DELETE FROM oauth_states WHERE expires_at <= ?', now);
    this.sql.exec('INSERT INTO oauth_states (hash, code_verifier, nonce, expires_at, next) VALUES (?, ?, ?, ?, ?)',
      await sha256(state), codeVerifier, nonce, now + OAUTH_STATE_MAX_AGE_MS, next);
    const u = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
    u.searchParams.set('client_id', clean(this.env.GOOGLE_CLIENT_ID));
    u.searchParams.set('redirect_uri', redirectUri(request));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'openid email');
    u.searchParams.set('state', state);
    u.searchParams.set('nonce', nonce);
    u.searchParams.set('code_challenge', await sha256(codeVerifier));
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('prompt', 'select_account');
    return Response.redirect(u.toString(), 302);
  }

  async finish(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let next = '';
    const back = (result: string, setCookie?: string) => {
      const target = new URL(next || '/', url.origin);
      if (result) target.searchParams.set('auth', result);
      const headers: Record<string, string> = { Location: target.toString(), 'Cache-Control': 'no-store' };
      if (setCookie) headers['Set-Cookie'] = setCookie;
      return new Response(null, { status: 303, headers });
    };
    if (!googleConfigured(this.env)) return back('google_not_configured');
    const state = clean(url.searchParams.get('state')), code = clean(url.searchParams.get('code'));
    const stateHash = await sha256(state);
    const saved = this.sql.exec<{ code_verifier: string; nonce: string; expires_at: number; next: string }>(
      'SELECT code_verifier, nonce, expires_at, next FROM oauth_states WHERE hash = ?', stateHash).toArray()[0];
    this.sql.exec('DELETE FROM oauth_states WHERE hash = ?', stateHash);
    // CLI のログインの途中なら、取りやめや失敗のあとも許可の画面へ戻してやり直せるようにする
    next = saved?.next ?? '';
    if (!state || !code || url.searchParams.get('error')) return back(clean(url.searchParams.get('error')) || 'google_cancelled');
    if (!saved || saved.expires_at <= Date.now()) return back('google_state_expired');

    let idToken: string;
    try {
      const r = await fetch(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code, client_id: clean(this.env.GOOGLE_CLIENT_ID), client_secret: clean(this.env.GOOGLE_CLIENT_SECRET),
          redirect_uri: redirectUri(request), grant_type: 'authorization_code', code_verifier: saved.code_verifier,
        }),
      });
      if (!r.ok) return back('google_token_exchange_failed');
      idToken = (await r.json<{ id_token: string }>()).id_token;
    } catch {
      return back('google_unavailable');
    }
    let identity: { sub: string; email: string };
    try {
      identity = await verifyGoogleIdToken(idToken, clean(this.env.GOOGLE_CLIENT_ID), saved.nonce);
    } catch {
      return back('google_identity_invalid');
    }
    const account = this.dir.login(identity.sub, identity.email);

    const token = randomToken(32);
    const now = Date.now();
    this.sql.exec('DELETE FROM account_sessions WHERE expires_at <= ?', now);
    this.sql.exec('INSERT INTO account_sessions (hash, account_id, expires_at) VALUES (?, ?, ?)', await sha256(token), account.id,
      now + SESSION_MAX_AGE_SECONDS * 1000);
    return back('', cookie(request, token, SESSION_MAX_AGE_SECONDS));
  }
}

function fail(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}
async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' ? body as Record<string, unknown> : {};
}

/** Google の ID トークンの署名と中身を確かめ、利用者番号（sub）と確認済みのメールアドレスを返す。 */
async function verifyGoogleIdToken(idToken: unknown, clientId: string, nonce: string): Promise<{ sub: string; email: string }> {
  if (typeof idToken !== 'string') throw new Error('missing_id_token');
  const [h, p, s] = idToken.split('.');
  if (!h || !p || !s) throw new Error('invalid_jwt');
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('invalid_algorithm');
  const r = await fetch(GOOGLE_JWKS_ENDPOINT, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('jwks_unavailable');
  const { keys } = await r.json<{ keys: (JsonWebKey & { kid?: string })[] }>();
  const jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('unknown_signing_key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`))) throw new Error('invalid_signature');
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!(payload.iss === 'https://accounts.google.com' || payload.iss === 'accounts.google.com')
    || !auds.includes(clientId) || Number(payload.exp) <= Date.now() / 1000
    || payload.nonce !== nonce || payload.email_verified !== true || !clean(payload.email) || !clean(payload.sub)) throw new Error('invalid_claims');
  return { sub: clean(payload.sub), email: clean(payload.email).toLowerCase() };
}
