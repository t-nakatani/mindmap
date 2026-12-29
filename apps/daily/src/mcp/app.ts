// Claude の会話の中に出す画面（MCP Apps、ui/mcp-app）のための道具と資源。
// map_open が画面を出し、画面は map_load・map_save・link_meta を呼んで読み書きする。
import { MAP_DAY, ToolError, body, dayOf, mapPath, send } from './common.ts';
import type { Args, Reply, Store } from './common.ts';
import { callAgentTool } from './tools.ts';

// 画面専用の道具。visibility が app なので、対応するホストではエージェントに見えない
const APP_ONLY = { ui: { visibility: ['app'] } };
export const UI_URI = 'ui://daily-todo/map.html';
export const UI_RESOURCE = { uri: UI_URI, name: 'map', title: 'ToDo マップ', description: '日次マインドマップの画面', mimeType: 'text/html;profile=mcp-app' };

export const APP_TOOLS = [
  { name: 'map_open', title: 'ToDo マップ', description: '会話の中に、その日のマインドマップ（day に long で長期マップ）の画面を出す。人が見て、そのまま編集できる。「ToDo を開いて」「マップを見せて」のときに使う。自分が読むだけなら map_show。', inputSchema: { type: 'object', properties: { day: MAP_DAY } },
    annotations: { readOnlyHint: true },
    // openai/ui の global は、Claude の Artifacts のページから直接開くための印
    _meta: { ui: { resourceUri: UI_URI }, 'openai/ui': { entrypoints: [{ type: 'global' }] } } },
  { name: 'map_load', description: 'map_open の画面専用。マップを丸ごと読む。known と同じ版なら中身を省く。', inputSchema: { type: 'object', properties: { day: MAP_DAY, known: { type: 'number' } } },
    annotations: { readOnlyHint: true }, _meta: APP_ONLY },
  { name: 'map_save', description: 'map_open の画面専用。画面で編集したマップを丸ごと書く。エージェントは map_op を使う。', inputSchema: { type: 'object', properties: { day: MAP_DAY, baseVersion: { type: 'number' }, map: { type: 'object' } }, required: ['day', 'baseVersion', 'map'] },
    _meta: APP_ONLY },
  { name: 'link_meta', description: 'map_open の画面専用。リンク先の題名を読む。', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    annotations: { readOnlyHint: true, openWorldHint: true }, _meta: APP_ONLY },
];

function appDay(a: Args): string {
  const day = dayOf(a);
  if (day !== 'long' && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ToolError(`日付は 2026-11-27 の形か long で書いてください: ${day}`);
  return day;
}

export async function callAppTool(store: Store, name: string, a: Args): Promise<Reply> {
  switch (name) {
    case 'map_open': {
      // 省いた日付はここで決める。あとで会話を開き直しても、同じ日のマップが出る
      const d = appDay(a);
      const text = await callAgentTool(store, 'map_show', { day: d });
      return { text, data: { day: d, outline: text } };
    }
    case 'map_load': {
      const d = appDay(a);
      const r = await store(mapPath(d));
      if (r.status === 404) return { text: 'まだありません', data: { day: d, version: 0, map: null } };
      const { version, name: _n, ...map } = await body(r);
      return { text: `版 ${version}`, data: a.known === version ? { day: d, version } : { day: d, version, map } };
    }
    case 'map_save': {
      const r = await send(store, 'PUT', mapPath(appDay(a)), { baseVersion: a.baseVersion, map: a.map });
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
  }
  throw new ToolError(`知らない道具です: ${name}`);
}
