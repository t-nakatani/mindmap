// エージェント向けの MCP サーバー（Streamable HTTP、POST /mcp に JSON-RPC、返事は JSON）。
// OAuth（src/worker.ts の OAuthProvider）を通ったリクエストだけが来る。ctx.props.email の人の Durable Object を読み書きする。
// map_open は MCP Apps の画面（page/app.*）を Claude の会話の中に出す。画面は map_load・map_save・link_meta を呼んで読み書きする。
// 道具はマップ（箇条書きで見る・操作を当てる）と紐付け。やること（ToDo）はマップのノードとして持つ。日付を省くと東京の今日。
import { newMap, outline, normalize, OPS } from '@t-nakatani/mindmap-core';
import type { MindMap } from '@t-nakatani/mindmap-core';

const SERVER = { name: 'daily-todo', version: '0.1.0' };
const PROTOCOLS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const WD = ['日', '月', '火', '水', '木', '金', '土'];

const todayTokyo = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const label = (day: string) => { if (day === 'long') return '長期'; const d = new Date(day + 'T00:00:00Z'); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WD[d.getUTCDay()]}）`; };
const mapName = (day: string) => `daily-${day}`;

const DAY = { type: 'string', description: '日付（YYYY-MM-DD）。省くと今日（東京）' };
// マップの道具だけは day に long を渡すと、日付をまたいで続く長期マップ（daily-long）を指す
// 画面専用の道具。visibility が app なので、対応するホストではエージェントに見えない
const APP_ONLY = { ui: { visibility: ['app'] } };
const UI_URI = 'ui://daily-todo/map.html';
const UI_RESOURCE = { uri: UI_URI, name: 'map', title: 'ToDo マップ', description: '日次マインドマップの画面', mimeType: 'text/html;profile=mcp-app' };
const MAP_DAY = { type: 'string', description: '日付（YYYY-MM-DD）か long（長期マップ）。省くと今日（東京）' };
const TOOLS = [
  { name: 'map_open', title: 'ToDo マップ', description: '会話の中に、その日のマインドマップ（day に long で長期マップ）の画面を出す。人が見て、そのまま編集できる。「ToDo を開いて」「マップを見せて」のときに使う。自分が読むだけなら map_show。', inputSchema: { type: 'object', properties: { day: MAP_DAY } },
    annotations: { readOnlyHint: true },
    // openai/ui の global は、Claude の Artifacts のページから直接開くための印
    _meta: { ui: { resourceUri: UI_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }] } } },
  { name: 'map_show', description: 'その日のマインドマップ（day に long で長期マップ）を箇条書きで見る。括弧の中がノードの ID。', inputSchema: { type: 'object', properties: { day: MAP_DAY } },
    annotations: { readOnlyHint: true } },
  { name: 'map_op', description: [
    'その日のマインドマップ（day に long で長期マップ）に操作を1つ当てる（マップが無ければ作る）。画面にはすぐ反映される。',
    'ノードは ID（n6）、完全一致の名前、経路（中心/市場/海外）で指す。操作の前に map_show で名前と ID を確かめる。',
    'add {text, under?, after?, root?, url?} / rename {node, text} / move {node, under? | root:true, after?} / remove {node}（子ごと消える）',
    'layout {node, mode: both|right|left} / side {node, side: left|right} / collapse {node} / expand {node}',
    'import {text: Markdown の箇条書き, under?}（replace は使わない）/ link {node, url} / unlink {node}',
  ].join('\n'), inputSchema: { type: 'object', properties: {
    day: MAP_DAY, op: { type: 'string', enum: [...OPS] },
    args: { type: 'object', description: '操作の引数（説明のとおり）', properties: {
      text: { type: 'string' }, node: { type: 'string' }, under: { type: 'string' }, after: { type: 'string' },
      root: { type: 'boolean' }, mode: { type: 'string' }, side: { type: 'string' }, url: { type: 'string' } } },
  }, required: ['op'] } },
  { name: 'link_list', description: 'その日（day に long で長期マップ）のノードと Claude のプロジェクト・スレッドの紐付けを見る。画面のマップの下に出る一覧と同じ。', inputSchema: { type: 'object', properties: { day: MAP_DAY } },
    annotations: { readOnlyHint: true } },
  { name: 'link_set', description: [
    'マップのノードに、作業しているプロジェクトとスレッドを紐付ける（同じノードは上書き。状態だけ変えるときも全部渡す）。',
    'node は ID（n6）か完全一致の名前。status は wait（本人待ち）・work（作業中）・done（完了）。url はスレッドの https の URL。',
  ].join('\n'), inputSchema: { type: 'object', properties: {
    day: MAP_DAY, node: { type: 'string' }, project: { type: 'string', description: 'プロジェクト名' },
    title: { type: 'string', description: 'スレッド名（短く）' }, url: { type: 'string' },
    status: { type: 'string', enum: ['wait', 'work', 'done'] } }, required: ['node', 'project', 'status'] } },
  { name: 'link_remove', description: 'ノードの紐付けを外す。', inputSchema: { type: 'object', properties: { day: MAP_DAY, node: { type: 'string' } }, required: ['node'] },
    annotations: { destructiveHint: true } },
  { name: 'map_load', description: 'map_open の画面専用。マップを丸ごと読む。known と同じ版なら中身を省く。', inputSchema: { type: 'object', properties: { day: MAP_DAY, known: { type: 'number' } } },
    annotations: { readOnlyHint: true }, _meta: APP_ONLY },
  { name: 'map_save', description: 'map_open の画面専用。画面で編集したマップを丸ごと書く。エージェントは map_op を使う。', inputSchema: { type: 'object', properties: { day: MAP_DAY, baseVersion: { type: 'number' }, map: { type: 'object' } }, required: ['day', 'baseVersion', 'map'] },
    _meta: APP_ONLY },
  { name: 'link_meta', description: 'map_open の画面専用。リンク先の題名を読む。', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    annotations: { readOnlyHint: true, openWorldHint: true }, _meta: APP_ONLY },
];

class ToolError extends Error {}

/** 道具の返事。data があれば structuredContent としても返す（画面が読む） */
type Reply = string | { text: string; data: Record<string, unknown> };

type Store = (path: string, init?: RequestInit) => Promise<Response>;

async function call(store: Store, name: string, a: Record<string, any>): Promise<Reply> {
  const day = typeof a.day === 'string' && a.day ? a.day : todayTokyo();
  const body = async (r: Response) => {
    const data = await r.json().catch(() => ({})) as any;
    if (!r.ok) throw new ToolError(data.error || `失敗しました（${r.status}）`);
    return data;
  };
  const send = (method: string, path: string, json: unknown) =>
    store(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
  const STATUS: Record<string, string> = { wait: '本人待ち', work: '作業中', done: '完了' };
  const links = (data: any, names: Map<string, string>) => {
    const list = data.links as any[];
    if (!list.length) return `${data.day} の紐付けはありません。`;
    return `${data.day} の紐付け\n` + list.map(l => `- ${names.get(l.node) ?? '（マップに無いノード）'} (${l.node}) → ${l.project}${l.title ? `「${l.title}」` : ''}  ${STATUS[l.status] ?? l.status}${l.url ? `  ${l.url}` : ''}`).join('\n');
  };
  const nodeNames = async () => {
    const r = await store(`/api/mindmap/map?name=${mapName(day)}`);
    if (!r.ok) return new Map<string, string>();
    const m = normalize((await r.json()) as MindMap);
    return new Map(m.nodes.map(n => [n.id, n.text] as [string, string]));
  };
  const appDay = () => {
    if (day !== 'long' && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ToolError(`日付は 2026-11-27 の形か long で書いてください: ${day}`);
    return day;
  };
  switch (name) {
    case 'map_open': {
      // 省いた日付はここで決める。あとで会話を開き直しても、同じ日のマップが出る
      const d = appDay();
      const text = await call(store, 'map_show', { day: d }) as string;
      return { text, data: { day: d, outline: text } };
    }
    case 'map_load': {
      const d = appDay();
      const r = await store(`/api/mindmap/map?name=${mapName(d)}`);
      if (r.status === 404) return { text: 'まだありません', data: { day: d, version: 0, map: null } };
      const { version, name: _n, ...map } = await body(r);
      return { text: `版 ${version}`, data: a.known === version ? { day: d, version } : { day: d, version, map } };
    }
    case 'map_save': {
      const r = await send('PUT', `/api/mindmap/map?name=${mapName(appDay())}`, { baseVersion: a.baseVersion, map: a.map });
      if (r.status === 409) {
        const now = await r.json() as any;
        return { text: '別の場所で更新されています', data: { conflict: true, version: now.version, map: now.map } };
      }
      const { version } = await body(r);
      return { text: `保存しました（版 ${version}）`, data: { ok: true, version } };
    }
    case 'link_meta': {
      const m = await body(await store(`/api/mindmap/unfurl?url=${encodeURIComponent(String(a.url ?? ''))}`));
      return { text: m.title || '', data: m };
    }
    case 'link_list': return links(await body(await store(`/api/links?day=${encodeURIComponent(day)}`)), await nodeNames());
    case 'link_set': case 'link_remove': {
      const names = await nodeNames();
      const want = String(a.node ?? '');
      let node = names.has(want) ? want : '';
      if (!node) {
        const hits = [...names].filter(([, t]) => t === want);
        if (hits.length > 1) throw new ToolError(`「${want}」は複数あります。ID で指してください: ${hits.map(h => h[0]).join('、')}`);
        node = hits[0]?.[0] ?? '';
      }
      if (!node && name === 'link_remove') node = want; // マップから消えたノードの紐付けも外せるように
      if (!node) throw new ToolError(`ノード「${want}」が ${day} のマップにありません。map_show で確かめてください。`);
      const res = name === 'link_set'
        ? await send('PUT', '/api/links', { day, node, project: a.project, title: a.title, url: a.url, status: a.status })
        : await send('DELETE', '/api/links', { day, node });
      return links(await body(res), names);
    }
    case 'map_show': {
      const r = await store(`/api/mindmap/map?name=${mapName(day)}`);
      if (r.status === 404) return `${day} のマップはまだありません（map_op の add で作れます。中心は「${label(day)}」）。`;
      const { version, name: _n, ...map } = await body(r);
      const m = normalize(map as MindMap);
      // 両側に枝を出す中心では、子が左右どちらにあるかを添える（画面での分け方を読めるように）
      const sides = m.nodes.filter(n => !n.parentId && (n.layout || 'both') === 'both').map(r => {
        const kids = r.children.map(id => m.nodes.find(n => n.id === id)!).filter(Boolean);
        const pick = (side: string) => kids.filter(k => (k.side || 'right') === side).map(k => `${k.text} (${k.id})`).join('、') || 'なし';
        return `${r.text} (${r.id}) の枝の向き\n  右: ${pick('right')}\n  左: ${pick('left')}`;
      });
      return outline(m, { withIds: true }) + (sides.length ? '\n' + sides.join('\n') + '\n' : '');
    }
    case 'map_op': {
      const args = { ...(a.args || {}) };
      if (a.op === 'import' && args.replace) throw new ToolError('import の replace は使えません（人の置いた位置が消えるため）。under を使ってください。');
      // マップが無ければ、画面と同じ中心ノード（日付）で作る
      const got = await store(`/api/mindmap/map?name=${mapName(day)}`);
      if (got.status === 404) await body(await send('PUT', `/api/mindmap/map?name=${mapName(day)}`, { baseVersion: 0, map: newMap(label(day)) }));
      else await body(got);
      const res = await body(await send('POST', `/api/mindmap/op?name=${mapName(day)}`, { op: a.op, args }));
      return res.message;
    }
  }
  throw new ToolError(`知らない道具です: ${name}`);
}

function rpc(id: unknown, result: unknown) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id: unknown, code: number, message: string) { return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }; }

/** POST /mcp を受ける。store は、その人の Durable Object へ API を投げる関数。appHtml は、map_open の画面（1ファイルの HTML）を読む関数。 */
export async function handleMcp(request: Request, store: Store, appHtml: () => Promise<string>): Promise<Response> {
  if (request.method === 'GET') return new Response(null, { status: 405, headers: { Allow: 'POST' } }); // SSE の配信はしない
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let msg: any;
  try { msg = await request.json(); } catch { return Response.json(rpcError(null, -32700, 'JSON ではありません'), { status: 400 }); }
  const batch = Array.isArray(msg);
  const out: unknown[] = [];
  for (const m of batch ? msg : [msg]) {
    const r = await one(m, store, appHtml);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(batch ? out : out[0], { headers: { 'Cache-Control': 'no-store' } });
}

async function one(m: any, store: Store, appHtml: () => Promise<string>): Promise<unknown | null> {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcError(m?.id, -32600, '不正なリクエストです');
  if (m.id === undefined) return null; // 通知（notifications/initialized など）
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return rpc(m.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER,
        instructions: 'ログインした本人の日次マインドマップ。ToDo・やることはマップのノードのこと（「ToDo を見て」は map_show、「ToDo を開いて・見せて」は map_open で画面を出す、「ToDo を足して」は map_op の add）。日付は YYYY-MM-DD、省くと東京の今日。マップを触る前に map_show で名前と ID を確かめる。削除は頼まれたときだけ。',
      });
    }
    case 'ping': return rpc(m.id, {});
    case 'tools/list': return rpc(m.id, { tools: TOOLS });
    case 'tools/call': {
      const name = m.params?.name, args = m.params?.arguments || {};
      try {
        const got = await call(store, name, args);
        return rpc(m.id, typeof got === 'string' ? { content: [{ type: 'text', text: got }] }
          : { content: [{ type: 'text', text: got.text }], structuredContent: got.data });
      } catch (e) {
        if (e instanceof ToolError) return rpc(m.id, { content: [{ type: 'text', text: e.message }], isError: true });
        throw e;
      }
    }
    case 'resources/list': return rpc(m.id, { resources: [UI_RESOURCE] });
    case 'resources/templates/list': return rpc(m.id, { resourceTemplates: [] });
    case 'resources/read': {
      if (m.params?.uri !== UI_URI) return rpcError(m.id, -32002, `知らない資源です: ${m.params?.uri}`);
      // 画面は1ファイルで外から何も読まないので、csp は既定（すべて止める）のまま
      return rpc(m.id, { contents: [{ uri: UI_URI, mimeType: UI_RESOURCE.mimeType, text: await appHtml(), _meta: { ui: { prefersBorder: true } } }] });
    }
    case 'prompts/list': return rpc(m.id, { prompts: [] });
  }
  return rpcError(m.id, -32601, `知らないメソッドです: ${m.method}`);
}
