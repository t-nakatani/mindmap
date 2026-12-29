// エージェント用の道具。マップを文字で読み、操作を1つずつ当てる。紐付けの読み書きもここ。
import { newMap, outline, normalize, OPS } from '@t-nakatani/mindmap-core';
import type { MindMap } from '@t-nakatani/mindmap-core';
import { label } from '../../ui/shared/days.ts';
import { MAP_DAY, ToolError, body, dayOf, mapPath, send } from './common.ts';
import type { Args, Store } from './common.ts';

export const AGENT_TOOLS = [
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
];

export async function callAgentTool(store: Store, name: string, a: Args): Promise<string> {
  const day = dayOf(a);
  const STATUS: Record<string, string> = { wait: '本人待ち', work: '作業中', done: '完了' };
  const links = (data: any, names: Map<string, string>) => {
    const list = data.links as any[];
    if (!list.length) return `${data.day} の紐付けはありません。`;
    return `${data.day} の紐付け\n` + list.map(l => `- ${names.get(l.node) ?? '（マップに無いノード）'} (${l.node}) → ${l.project}${l.title ? `「${l.title}」` : ''}  ${STATUS[l.status] ?? l.status}${l.url ? `  ${l.url}` : ''}`).join('\n');
  };
  const nodeNames = async () => {
    const r = await store(mapPath(day));
    if (!r.ok) return new Map<string, string>();
    const m = normalize((await r.json()) as MindMap);
    return new Map(m.nodes.map(n => [n.id, n.text] as [string, string]));
  };
  switch (name) {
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
        ? await send(store, 'PUT', '/api/links', { day, node, project: a.project, title: a.title, url: a.url, status: a.status })
        : await send(store, 'DELETE', '/api/links', { day, node });
      return links(await body(res), names);
    }
    case 'map_show': {
      const r = await store(mapPath(day));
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
      const got = await store(mapPath(day));
      if (got.status === 404) await body(await send(store, 'PUT', mapPath(day), { baseVersion: 0, map: newMap(label(day)) }));
      else await body(got);
      const res = await body(await send(store, 'POST', mapPath(day, 'op'), { op: a.op, args }));
      return res.message;
    }
  }
  throw new ToolError(`知らない道具です: ${name}`);
}
