// テスト用に、Durable Object の API（mindmap-server の MindmapMaps）のうち map と op をメモリの上でまねる。
import { applyOp, normalize } from '@t-nakatani/mindmap-core';

export function memoryApi(initial = {}) {
  const maps = new Map(Object.entries(initial).map(([name, map]) => [name, { map, version: 1 }]));
  return async (path, init = {}) => {
    const url = new URL(path, 'https://x.test');
    const name = url.searchParams.get('name'), cur = maps.get(name);
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.pathname === '/api/mindmap/map' && (init.method ?? 'GET') === 'GET')
      return cur ? Response.json({ ...cur.map, name, version: cur.version }) : Response.json({ error: 'ありません' }, { status: 404 });
    if (url.pathname === '/api/mindmap/map') {
      if (body.baseVersion !== (cur?.version ?? 0)) return Response.json({ error: '古い版です', ...cur }, { status: 409 });
      maps.set(name, { map: normalize(body.map), version: body.baseVersion + 1 });
      return Response.json({ ok: true, version: body.baseVersion + 1 });
    }
    if (url.pathname === '/api/mindmap/op') {
      const res = applyOp(cur.map, body.op, body.args);
      maps.set(name, { map: res.map ?? cur.map, version: cur.version + 1 });
      return Response.json({ message: res.message });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  };
}
