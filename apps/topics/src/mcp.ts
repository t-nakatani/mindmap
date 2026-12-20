// エージェント向けの MCP サーバー（Streamable HTTP、POST /mcp に JSON-RPC、返事は JSON）。作りは apps/daily/src/mcp.ts と同じ。
// 主な使い手は、音声の通話の相手をしている Claude。通話の終わりに、話したトピックを topic_upsert で登録・更新する。
const SERVER = { name: 'topics', version: '0.1.0' };
const PROTOCOLS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const STATE = { type: 'string', enum: ['me', 'wait', 'done', 'drop'], description: 'me=要対応（Tomoya が動く） wait=検討中 done=決定 drop=見送り' };
const LABEL: Record<string, string> = { me: '要対応', wait: '検討中', done: '決定', drop: '見送り' };

const TOOLS = [
  { name: 'topic_list', description: 'トピックの一覧（進行中と終わった）。登録の前に、同じ話題が既にないかをこれで確かめる。',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'topic_get', description: '1件のトピックと経緯（話題が出た通話ごとの一言）を見る。id は topic_list の id。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { readOnlyHint: true } },
  { name: 'topic_upsert', description: [
    'トピックを作るか直す。id を渡すとそのトピック、無ければ同じ題名のトピックを直し、どちらも無ければ作る。渡さない欄はそのまま。',
    '通話で話したトピックごとに1回呼ぶ。mention に、その通話で Tomoya が話した言葉をそのまま短く（言い換えない）入れる。これが画面で思い出す手がかりになる。',
    'title は Tomoya の言葉に近い短い題名（30字程度）。conclusion はいまの結論、next は次にやること（無ければ空）。',
    '終わったトピックに mention を足すと、state を渡さなければ検討中に戻る。',
  ].join('\n'), inputSchema: { type: 'object', properties: {
    id: { type: 'string' }, title: { type: 'string' }, state: STATE,
    conclusion: { type: 'string' }, next: { type: 'string' },
    threadUrl: { type: 'string', description: '関係する Claude のスレッドの https の URL' },
    mention: { type: 'object', description: 'この通話での経緯を1行足す', properties: {
      quote: { type: 'string', description: 'Tomoya が話した一言（120字まで、言い換えない）' },
      what: { type: 'string', description: 'その回に何が起きたか（決まったこと等）' },
      call: { type: 'string', description: '通話の名前か長さ（例: 通話 18分）' },
      at: { type: 'string', description: '話した時刻（ISO 8601）。省くと今' } }, required: ['quote'] },
  } } },
  { name: 'topic_delete', description: 'トピックを経緯ごと消す。頼まれたときだけ使う。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { destructiveHint: true } },
];

class ToolError extends Error {}
// 時刻は東京で見せる（例: 2026-12-20 12:04）
const jst = (iso: string) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 16);
type Store = (path: string, init?: RequestInit) => Promise<Response>;

const line = (t: any) => `- ${t.title}  (id ${t.id}、${LABEL[t.state] ?? t.state}、経緯${t.mentions}件、最後 ${jst(t.lastAt)})${t.next ? `\n  次: ${t.next}` : ''}`;
const detail = (t: any) => [
  `${t.title}  (id ${t.id}、${LABEL[t.state] ?? t.state})`,
  t.conclusion && `結論: ${t.conclusion}`, t.next && `次にやること: ${t.next}`, t.threadUrl && `スレッド: ${t.threadUrl}`,
  '経緯:', ...(t.log.length ? t.log.map((m: any) => `- ${jst(m.at)} ${m.call ? `${m.call} ` : ''}「${m.quote}」${m.what ? ` ${m.what}` : ''}`) : ['- なし']),
].filter(Boolean).join('\n');

async function call(store: Store, name: string, a: Record<string, any>): Promise<string> {
  const body = async (r: Response) => {
    const data = await r.json().catch(() => ({})) as any;
    if (!r.ok) throw new ToolError(data.error || `失敗しました（${r.status}）`);
    return data;
  };
  const id = encodeURIComponent(String(a.id ?? ''));
  switch (name) {
    case 'topic_list': {
      const { open, done } = await body(await store('/api/topics'));
      return `進行中（${open.length}）\n${open.map(line).join('\n') || '- なし'}\n終わった（${done.length}）\n${done.map(line).join('\n') || '- なし'}`;
    }
    case 'topic_get': return detail(await body(await store(`/api/topics/${id}`)));
    case 'topic_upsert': {
      const { id: tid, title, state, conclusion, next, threadUrl, mention } = a;
      return detail(await body(await store('/api/topics', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: tid, title, state, conclusion, next, threadUrl, mention }) })));
    }
    case 'topic_delete': await body(await store(`/api/topics/${id}`, { method: 'DELETE' })); return '消しました。';
  }
  throw new ToolError(`知らない道具です: ${name}`);
}

const rpc = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export async function handleMcp(request: Request, store: Store): Promise<Response> {
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let msg: any;
  try { msg = await request.json(); } catch { return Response.json(rpcError(null, -32700, 'JSON ではありません'), { status: 400 }); }
  const batch = Array.isArray(msg);
  const out: unknown[] = [];
  for (const m of batch ? msg : [msg]) { const r = await one(m, store); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(batch ? out : out[0], { headers: { 'Cache-Control': 'no-store' } });
}

async function one(m: any, store: Store): Promise<unknown | null> {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcError(m?.id, -32600, '不正なリクエストです');
  if (m.id === undefined) return null;
  switch (m.method) {
    case 'initialize': {
      const asked = m.params?.protocolVersion;
      return rpc(m.id, { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: SERVER,
        instructions: 'Tomoya のトピック整理。音声の通話の終わりに、話したトピックごとに topic_upsert を呼ぶ。先に topic_list で同じ話題を探し、あれば id で直す。mention.quote は Tomoya の言葉をそのまま短く。削除は頼まれたときだけ。' });
    }
    case 'ping': return rpc(m.id, {});
    case 'tools/list': return rpc(m.id, { tools: TOOLS });
    case 'tools/call': {
      try { return rpc(m.id, { content: [{ type: 'text', text: await call(store, m.params?.name, m.params?.arguments || {}) }] }); }
      catch (e) { if (e instanceof ToolError) return rpc(m.id, { content: [{ type: 'text', text: e.message }], isError: true }); throw e; }
    }
    case 'resources/list': return rpc(m.id, { resources: [] });
    case 'prompts/list': return rpc(m.id, { prompts: [] });
  }
  return rpcError(m.id, -32601, `知らないメソッドです: ${m.method}`);
}
