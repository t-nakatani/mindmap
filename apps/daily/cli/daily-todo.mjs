#!/usr/bin/env node
// 日次 ToDo の読み取り用 CLI（エージェント向け）。依存なし、Node 18 以上で動く。
//
// ログインはブラウザで行う。Worker がもう持っている OAuth（workers-oauth-provider、/register・/authorize・/token）を使い、
// このコンピューターの 127.0.0.1 で返事を受ける（RFC 8252 のループバック、PKCE）。許可の画面は Cloudflare Access の内側なので、
// Access を通った本人だけが許可できる。トークンは /mcp に Bearer で付け、MCP の道具（map_show・todo_list）を呼ぶ。
// 認証情報は ~/.config/daily-todo/credentials.json（0600）。アクセストークンが切れたらリフレッシュトークンで取り直す。
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const DEFAULT_URL = 'https://daily-todo.tomoya-12.workers.dev';
const baseUrl = (process.env.DAILY_TODO_URL || DEFAULT_URL).replace(/\/+$/, '');
const credentialsPath = process.env.DAILY_TODO_CONFIG || join(homedir(), '.config', 'daily-todo', 'credentials.json');
const REDIRECT_PATH = '/callback';

class Failure extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function postForm(url, form) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Failure(data.error_description || data.error || `HTTP ${r.status}`, r.status);
  return data;
}

async function metadata(base) {
  const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
  if (!r.ok) throw new Failure(`認可サーバーの情報を読めませんでした（${r.status}）`, r.status);
  return r.json();
}

// ---------- 認証情報 ----------
async function readCredentials() {
  try { return JSON.parse(await readFile(credentialsPath, 'utf8')); } catch { return null; }
}
async function saveCredentials(c) {
  await mkdir(dirname(credentialsPath), { recursive: true, mode: 0o700 });
  await writeFile(credentialsPath, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
  await chmod(credentialsPath, 0o600);
}
const withTokens = (c, t) => ({
  ...c,
  accessToken: t.access_token,
  refreshToken: t.refresh_token || c.refreshToken,
  expiresAt: new Date(Date.now() + (Number(t.expires_in) || 3600) * 1000).toISOString(),
});

// ---------- ログイン ----------
function openBrowser(url) {
  const [cmd, args] = platform() === 'darwin' ? ['open', [url]] : platform() === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch { /* URL は画面にも出している */ }
}

/** 127.0.0.1 の空いているポートで、認可の返事（?code=…&state=…）を1回だけ受ける。 */
function listenForCallback() {
  let resolve, reject;
  const result = new Promise((res, rej) => { resolve = res; reject = rej; });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== REDIRECT_PATH) { res.writeHead(404).end(); return; }
    const ok = url.searchParams.has('code');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>日次 ToDo CLI</title><body style="font-family:sans-serif;margin:48px">
<p>${ok ? 'ログインしました。このタブは閉じてかまいません。' : '許可されませんでした。ターミナルに戻ってください。'}</p></body>`);
    resolve(url);
  });
  server.on('error', reject);
  const ready = new Promise((res) => server.listen(0, '127.0.0.1', () => res(server.address().port)));
  return { ready, result, close: () => { server.close(); server.closeAllConnections?.(); } };
}

async function login(args) {
  const manual = args.includes('--no-browser');
  const meta = await metadata(baseUrl);
  const resource = `${baseUrl}/mcp`;

  // 手元のアプリとして登録する（秘密なしのクライアント。ポートは毎回変わってよい）
  const client = await postJson(meta.registration_endpoint, {
    client_name: `日次 ToDo CLI (${hostname()})`,
    redirect_uris: [`http://127.0.0.1${REDIRECT_PATH}`],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });

  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const cb = manual ? null : listenForCallback();
  const port = cb ? await cb.ready : 9; // --no-browser のときは届かない番号。アドレス欄の URL を貼ってもらう
  const redirectUri = `http://127.0.0.1:${port}${REDIRECT_PATH}`;
  const authUrl = new URL(meta.authorization_endpoint);
  authUrl.search = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state, resource,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  }).toString();

  console.log('ブラウザで日次 ToDo を開いて、「許可する」を押してください。');
  console.log(authUrl.toString());

  let returned;
  if (manual) {
    console.log('\n許可したあと、ブラウザのアドレス欄に出た URL（http://127.0.0.1:9/callback?code=…）をここに貼ってください。');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    returned = new URL((await rl.question('> ')).trim());
    rl.close();
  } else {
    openBrowser(authUrl.toString());
    console.log('\n承認を待っています…（5 分で切れます）');
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Failure('時間切れです。daily-todo login をもう一度実行してください。')), 5 * 60e3); });
    try {
      returned = await Promise.race([cb.result, timeout]);
    } finally { clearTimeout(timer); cb.close(); }
  }

  if (returned.searchParams.get('state') !== state) throw new Failure('state が合いません。daily-todo login をもう一度実行してください。');
  const code = returned.searchParams.get('code');
  if (!code) throw new Failure(`許可されませんでした（${returned.searchParams.get('error') || '理由なし'}）`);

  const tokens = await postForm(meta.token_endpoint, {
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource,
  });
  const creds = withTokens({ baseUrl, clientId: client.client_id, tokenEndpoint: meta.token_endpoint, resource }, tokens);
  await saveCredentials(creds);
  await mcp(creds, 'tools/list', {});
  console.log('\n✓ ログインしました（日次 ToDo の読み取りが使えます）');
}

async function postJson(url, json) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Failure(data.error_description || data.error || `HTTP ${r.status}`, r.status);
  return data;
}

// ---------- トークンと MCP ----------
async function requireCredentials() {
  const c = await readCredentials();
  if (!c?.refreshToken && !c?.accessToken) throw new Failure('ログインしていません。先に daily-todo login を実行してください。', 401);
  return c;
}

async function refresh(c) {
  if (!c.refreshToken) throw new Failure('認証が切れました。daily-todo login をもう一度実行してください。', 401);
  try {
    const t = await postForm(c.tokenEndpoint, { grant_type: 'refresh_token', refresh_token: c.refreshToken, client_id: c.clientId, resource: c.resource });
    const next = withTokens(c, t);
    await saveCredentials(next);
    return next;
  } catch (e) {
    if (e instanceof Failure && e.status >= 400 && e.status < 500) throw new Failure('認証が切れました。daily-todo login をもう一度実行してください。', 401);
    throw e;
  }
}

let rpcId = 0;
/** /mcp に JSON-RPC を1つ送る。アクセストークンが切れていれば（切れかけ・401 でも）取り直す。 */
async function mcp(c, method, params) {
  if (!c.expiresAt || Date.parse(c.expiresAt) - Date.now() < 60e3) c = await refresh(c);
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${c.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${c.accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
    if (r.status === 401 && attempt === 0) { c = await refresh(c); continue; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Failure(data.error_description || data.error || `HTTP ${r.status}`, r.status);
    if (data.error) throw new Failure(data.error.message || 'MCP のエラー');
    return data.result;
  }
}

async function tool(name, args) {
  const c = await requireCredentials();
  const result = await mcp(c, 'tools/call', { name, arguments: args });
  const text = (result.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  if (result.isError) throw new Failure(text || '失敗しました');
  return text;
}

// ---------- 読み取りの道具 ----------
const optionValue = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
function dayArg(args, allowLong) {
  const day = optionValue(args, '--day') || args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1] === '--day'));
  if (!day || day === 'today') return undefined;
  if (allowLong && day === 'long') return day;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Failure(`日付は YYYY-MM-DD${allowLong ? '・long' : ''}・today で指定してください（${day}）`);
  return day;
}
const todayTokyo = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

async function show(name, args, allowLong) {
  const day = dayArg(args, allowLong);
  const text = await tool(name, day ? { day } : {});
  if (args.includes('--json')) console.log(JSON.stringify({ day: day || todayTokyo(), text }, null, 2));
  else console.log(text.trimEnd());
}

async function status() {
  const c = await requireCredentials();
  await mcp(c, 'tools/list', {});
  const now = await readCredentials();
  console.log(`接続先: ${now.baseUrl}`);
  console.log('ログイン: 有効（読み取りを確かめました）');
  console.log(`アクセストークンの期限: ${new Date(now.expiresAt).toLocaleString('ja-JP')}（自動で取り直します）`);
}

async function logout() {
  const c = await readCredentials();
  if (!c) { console.log('ログインしていません。'); return; }
  // サーバー側でも失効させる（失敗しても手元は消す）
  for (const token of [c.refreshToken, c.accessToken].filter(Boolean)) {
    await postForm(c.tokenEndpoint, { token, client_id: c.clientId }).catch(() => undefined);
  }
  await rm(credentialsPath, { force: true });
  console.log('✓ ログアウトしました');
}

function help() {
  console.log(`日次 ToDo CLI（読み取り専用）

使い方:
  daily-todo login [--no-browser]       ブラウザで許可してログインする
  daily-todo status                     ログインを確かめる
  daily-todo map [DAY] [--json]         その日のマインドマップ（DAY: YYYY-MM-DD・today・long）
  daily-todo todos [DAY] [--json]       その日の ToDo
  daily-todo logout

DAY を省くと東京の今日。

環境変数:
  DAILY_TODO_URL      接続先（既定 ${DEFAULT_URL}）
  DAILY_TODO_CONFIG   認証情報のファイル（既定 ~/.config/daily-todo/credentials.json）
`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'login') return login(args);
  if (cmd === 'status') return status();
  if (cmd === 'logout') return logout();
  if (cmd === 'map') return show('map_show', args, true);
  if (cmd === 'todos') return show('todo_list', args, false);
  help();
  if (cmd && !['help', '--help', '-h'].includes(cmd)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`エラー: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
