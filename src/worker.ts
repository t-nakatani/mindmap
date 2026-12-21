// 入口の Worker。ページは静的アセット（public/）が配り、/api/ と公開リンクのページ（/p/<トークン>）だけがここに来る。
// ログインと名簿（/api/auth/・/api/spaces・/api/shares）は Durable Object `main` へ渡す。
// マップの API は、先に `main` で主と ?space= の領域への権限を確かめ（src/store.ts の access）、
// 結果を X-Mindmap-Access に付けて、その領域の Durable Object へ渡す。外から来た同じ名前のヘッダは上書きする。
// 公開リンク（/api/p/<トークン>/…）はログインなしで受け、`main` の索引でトークンから領域を引いて、X-Mindmap-Public を付けて渡す。
import { sameOrigin } from './auth.ts';
import { ACCESS_HEADER, PUBLIC_HEADER, storeStub } from './store.ts';
export { MindmapStore } from './store.ts';

const noStore = { 'Cache-Control': 'no-store' };

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // 公開リンクのページは同じ index.html。ページが URL を見て閲覧だけの形で開く
    if (/^\/p\/[^/]+\/?$/.test(url.pathname)) {
      const page = await env.ASSETS.fetch(new Request(new URL('/', url), { headers: request.headers }));
      const res = new Response(page.body, page);
      res.headers.set('X-Robots-Tag', 'noindex, nofollow');
      res.headers.set('Referrer-Policy', 'no-referrer');
      return res;
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const main = storeStub(env, 'main');

    const pub = url.pathname.match(/^\/api\/p\/([^/]+)(\/(?:map|ws|unfurl))$/);
    if (pub) {
      const spaceId = await main.publicSpace(pub[1]);
      if (!spaceId) return Response.json({ error: 'このリンクは無効です。公開をやめたか、マップが消されました' }, { status: 404, headers: noStore });
      const headers = new Headers(request.headers);
      headers.delete(ACCESS_HEADER);
      headers.delete('Cookie');
      headers.delete('Authorization');
      headers.set(PUBLIC_HEADER, pub[1]);
      headers.set(`${PUBLIC_HEADER}-Space`, spaceId);
      const target = new URL(`/api/p${pub[2]}${url.search}`, url);
      return storeStub(env, { space: spaceId }).fetch(new Request(target, { method: request.method, headers }));
    }

    if (url.pathname.startsWith('/api/auth/') || url.pathname === '/api/spaces' || url.pathname === '/api/shares') return main.fetch(request);

    const a = await main.access(request.url, request.headers.get('Cookie') || '', request.headers.get('Authorization') || '',
      url.searchParams.get('space') || '');
    if ('error' in a) return Response.json({ error: a.error }, { status: a.status, headers: noStore });
    if (a.via === 'session' && !sameOrigin(request)) return Response.json({ error: '別のサイトからの書き込みは受けません' }, { status: 403 });
    const headers = new Headers(request.headers);
    headers.set(ACCESS_HEADER, JSON.stringify({ spaceId: a.spaceId, accountId: a.accountId, role: a.role }));
    headers.delete(PUBLIC_HEADER);
    headers.delete(`${PUBLIC_HEADER}-Space`);
    return storeStub(env, { space: a.spaceId }).fetch(new Request(request, { headers }));
  },
} satisfies ExportedHandler<Env>;
