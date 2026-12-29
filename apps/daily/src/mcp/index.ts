// エージェント向けの MCP サーバー（Streamable HTTP、POST /mcp に JSON-RPC、返事は JSON）。
// OAuth（src/worker.ts の OAuthProvider）を通ったリクエストだけが来る。ctx.props.email の人の Durable Object を読み書きする。
// ここは JSON-RPC の受け答えだけ。道具は tools.ts（エージェント用）と app.ts（会話の中の画面用）にある。
// やること（ToDo）はマップのノードとして持つ。日付を省くと東京の今日。
import { ToolError } from './common.ts';
import type { Store } from './common.ts';
import { AGENT_TOOLS, callAgentTool } from './tools.ts';
import { APP_TOOLS, UI_RESOURCE, UI_URI, callAppTool } from './app.ts';

const SERVER = { name: 'daily-todo', version: '0.1.0' };
const PROTOCOLS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];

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
    case 'tools/list': return rpc(m.id, { tools: [...AGENT_TOOLS, ...APP_TOOLS] });
    case 'tools/call': {
      const name = m.params?.name, args = m.params?.arguments || {};
      try {
        const got = await (APP_TOOLS.some(t => t.name === name) ? callAppTool : callAgentTool)(store, name, args);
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
