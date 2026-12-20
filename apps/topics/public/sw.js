// オフラインでも最後に見た一覧を出すための service worker。
// 画面の骨組みは「キャッシュを返しつつ裏で取り直す」、/api/topics の GET は「ネットを先に、だめならキャッシュ」。
// Cloudflare Access のログインへ飛ばされる応答（リダイレクト）はキャッシュしない。
const CACHE = 'topics-v1';
const SHELL = ['/', '/app.js', '/manifest.webmanifest', '/icon.svg', '/icon-180.png', '/icon-192.png'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

const keep = (r) => r.ok && r.type === 'basic' && !r.redirected;

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(mcp|authorize|token|register|\.well-known|cdn-cgi)/.test(url.pathname)) return;
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(fetch(req).then((r) => { if (keep(r)) { const c = r.clone(); caches.open(CACHE).then((k) => k.put(req, c)); } return r; })
      .catch(() => caches.match(req).then((r) => r || Response.json({ error: 'オフラインです' }, { status: 503 }))));
    return;
  }
  // ページ（/ と /t/<id>）は同じ骨組み
  const key = req.mode === 'navigate' ? '/' : req;
  e.respondWith(caches.match(key).then((hit) => {
    const net = fetch(req).then((r) => { if (keep(r)) { const c = r.clone(); caches.open(CACHE).then((k) => k.put(key, c)); } return r; });
    return hit ? (e.waitUntil(net.catch(() => {})), hit) : net;
  }));
});
