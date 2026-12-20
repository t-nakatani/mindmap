// トピック整理の画面。依存なし。データは /api/topics（Worker → 人ごとの Durable Object）。
// 一覧は「進行中」「終わった」の2ページを横に並べ、上の切り替えか左右フリック（scroll-snap）で移る。
// 行を左へスワイプすると「終わった」（終わった側では「再開」）のボタンが出る。押すと経緯の画面が右から重なる。
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const LABEL = { me: '要対応', wait: '検討中', done: '決定', drop: '見送り' };
const isOpen = (s) => s === 'me' || s === 'wait';
const reduce = matchMedia('(prefers-reduced-motion: reduce)');

let data = { open: [], done: [] };
let current = null; // 開いているトピックの詳細
let last = null;    // 元に戻すための直前の変更 {id, from}

// ---------- 時刻（東京） ----------
const dayOf = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
function when(iso) {
  const d = new Date(iso); if (Number.isNaN(+d)) return '';
  const today = dayOf(new Date()), y = dayOf(new Date(Date.now() - 864e5)), k = dayOf(d);
  if (k === today) return d.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });
  if (k === y) return '昨日';
  const [, m, dd] = k.split('-'); return `${+m}/${+dd}`;
}
const stamp = (iso) => { const w = when(iso); return /^\d/.test(w) && w.includes(':') ? `今日 ${w}` : w; };

// ---------- API ----------
async function api(path, init) {
  const r = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) }, credentials: 'same-origin' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `失敗しました（${r.status}）`);
  return body;
}

// ---------- 一覧 ----------
function row(t) {
  const finished = !isOpen(t.state);
  const line = t.next ? `次：${t.next}` : (t.conclusion || '');
  return `<div class="row hs">
    <button class="main" type="button" data-open="${esc(t.id)}">
      <span class="mark ${esc(t.state)}" aria-hidden="true"></span>
      <span class="body">
        <span class="head"><span class="title">${esc(t.title)}</span><span class="when">${esc(when(t.lastAt))}</span></span>
        ${line ? `<span class="line">${esc(line)}</span>` : ''}
        <span class="meta"><span class="st ${esc(t.state)}">${esc(LABEL[t.state] || t.state)}</span>${t.mentions ? `通話${t.mentions}回` : ''}</span>
      </span>
    </button>
    <button class="act" type="button" data-move="${esc(t.id)}" data-to="${finished ? 'wait' : 'done'}" style="background:${finished ? 'var(--color-state-reopen)' : 'var(--color-state-done)'}">${finished ? '再開' : '終わった'}</button>
  </div>`;
}
function renderList() {
  const page = (list, hint, empty) => (list.length ? list.map(row).join('') + `<div class="hint">${hint}</div>` : `<div class="empty">${empty}</div>`);
  $('#page-open').innerHTML = page(data.open, '行を左へスワイプすると「終わった」に移せます。押すと経緯が開きます。', '進行中のトピックはありません');
  $('#page-done').innerHTML = page(data.done, '話がまた出たら、自動で進行中に戻ります。', '終わったトピックはまだありません');
  $('#tab-open').textContent = `進行中 ${data.open.length}`;
  $('#tab-done').textContent = `終わった ${data.done.length}`;
  const latest = [...data.open, ...data.done].map((t) => t.lastAt).sort().pop();
  $('#sub').textContent = latest ? `最後に話した ${stamp(latest)}` : '';
}
async function load() {
  try { data = await api('/api/topics'); renderList(); }
  catch (e) { $('#page-open').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
}

// 切り替えとフリックを同期する
const pager = $('#pager');
function select(i) {
  $('#tab-open').setAttribute('aria-selected', String(i === 0));
  $('#tab-done').setAttribute('aria-selected', String(i === 1));
}
$('#tab-open').addEventListener('click', () => pager.scrollTo({ left: 0, behavior: reduce.matches ? 'auto' : 'smooth' }));
$('#tab-done').addEventListener('click', () => pager.scrollTo({ left: pager.clientWidth, behavior: reduce.matches ? 'auto' : 'smooth' }));
pager.addEventListener('scroll', () => select(Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth))), { passive: true });

// 状態を移す（スワイプのボタンと経緯の画面のボタンから）
async function move(id, to) {
  const t = [...data.open, ...data.done].find((x) => x.id === id) || current;
  if (!t) return;
  last = { id, from: t.state, title: t.title };
  try {
    const d = await api(`/api/topics/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ state: to }) });
    if (current?.id === id) { current = d; renderDetail(); }
    await load();
    toast(`「${t.title}」を${isOpen(to) ? '進行中に戻しました' : '終わったにしました'}`);
  } catch (e) { toast(e.message, false); }
}
pager.addEventListener('click', (e) => {
  const mv = e.target.closest('[data-move]'); if (mv) return move(mv.dataset.move, mv.dataset.to);
  const op = e.target.closest('[data-open]'); if (op) openTopic(op.dataset.open);
});

// 元に戻す
let toastTimer = 0;
function toast(text, undoable = true) {
  $('#toast-text').textContent = text;
  $('#undo').hidden = !undoable;
  $('#toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 6000);
}
$('#undo').addEventListener('click', async () => {
  if (!last) return; const l = last; last = null; $('#toast').hidden = true;
  try {
    const d = await api(`/api/topics/${encodeURIComponent(l.id)}`, { method: 'PATCH', body: JSON.stringify({ state: l.from }) });
    if (current?.id === l.id) { current = d; renderDetail(); }
    await load();
  } catch (e) { toast(e.message, false); }
});

// 引っぱって更新（一覧の一番上で下へ引く）
{
  let y0 = null, dy = 0;
  const pull = $('#pull');
  pager.addEventListener('touchstart', (e) => { const p = e.target.closest('.page'); y0 = p && p.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  pager.addEventListener('touchmove', (e) => {
    if (y0 === null) return; dy = e.touches[0].clientY - y0;
    pull.style.height = dy > 0 ? `${Math.min(56, dy / 2)}px` : '0';
    pull.textContent = dy > 100 ? '離すと更新' : '引っぱって更新';
  }, { passive: true });
  pager.addEventListener('touchend', async () => {
    if (y0 === null) return; y0 = null;
    if (dy > 100) { pull.textContent = '更新中…'; await load(); }
    pull.style.height = '0';
  });
}

// ---------- 経緯の画面 ----------
const detail = $('#detail');
function renderDetail() {
  const t = current; if (!t) return;
  const finished = !isOpen(t.state);
  const since = t.log.length ? stamp(t.log[t.log.length - 1].at) : stamp(t.createdAt);
  detail.innerHTML = `
    <div class="back"><button type="button" id="back"><svg width="12" height="20" viewBox="0 0 12 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2 2 10l8 8"/></svg>${finished ? '終わった' : '進行中'}</button></div>
    <div class="scroll hs">
      <div class="dhead"><span class="mark ${esc(t.state)}" aria-hidden="true"></span><span class="st ${esc(t.state)}">${esc(LABEL[t.state])}</span>
        <span style="color:var(--color-text-tertiary)">通話${t.log.length}回 · ${esc(since)} から</span></div>
      <h2>${esc(t.title)}</h2>
      ${t.conclusion || t.next ? `<div class="card">
        ${t.conclusion ? `<div><div class="k">いまの結論</div><div class="v">${esc(t.conclusion)}</div></div>` : ''}
        ${t.next ? `<div><div class="k">次にやること</div><div class="v">${esc(t.next)}</div></div>` : ''}
      </div>` : ''}
      <h3>経緯</h3>
      ${t.log.length ? t.log.map((m) => `<div class="log"><div class="rail" aria-hidden="true"><i></i><b></b></div><div class="c">
        <div class="k">${esc(stamp(m.at))}${m.call ? ` · ${esc(m.call)}` : ''}</div>
        <div class="q">「${esc(m.quote)}」</div>${m.what ? `<div class="w">${esc(m.what)}</div>` : ''}</div></div>`).join('') : '<div class="k">まだありません</div>'}
    </div>
    <div class="bar">
      <a class="sec" ${t.threadUrl ? `href="${esc(t.threadUrl)}" target="_blank" rel="noopener"` : 'aria-disabled="true"'}>スレッドを開く</a>
      <button type="button" class="pri${finished ? ' reopen' : ''}" id="toggle">${finished ? '進行中に戻す' : '終わったにする'}</button>
    </div>`;
  $('#back').addEventListener('click', () => history.back());
  $('#toggle').addEventListener('click', () => move(t.id, finished ? 'wait' : 'done'));
}
let opening = 0; // 開いた順の番号。遅れて届いた前のトピックの応答で、今のトピックを上書きしないため
async function openTopic(id, push = true) {
  const mine = ++opening;
  if (push) history.pushState({ id }, '', `/t/${encodeURIComponent(id)}`);
  detail.classList.add('open'); detail.setAttribute('aria-hidden', 'false');
  const t = [...data.open, ...data.done].find((x) => x.id === id);
  current = t ? { ...t, log: [] } : null;
  if (current) renderDetail(); else detail.innerHTML = '';
  try {
    const d = await api(`/api/topics/${encodeURIComponent(id)}`);
    if (mine !== opening) return;
    current = d; renderDetail();
  } catch (e) {
    if (mine !== opening) return;
    detail.innerHTML = `<div class="back"><button type="button" onclick="history.back()">戻る</button></div><div class="err">${esc(e.message)}</div>`; }
}
function closeTopic() { opening++; detail.classList.remove('open'); detail.setAttribute('aria-hidden', 'true'); current = null; }
addEventListener('popstate', () => { const m = location.pathname.match(/^\/t\/([^/]+)/); m ? openTopic(decodeURIComponent(m[1]), false) : closeTopic(); });

// 左の端から右へ引いて戻る（スタンドアロンの PWA には OS の戻る操作がないため）
{
  let x0 = null, dx = 0;
  detail.addEventListener('touchstart', (e) => { const x = e.touches[0].clientX; x0 = x < 24 ? x : null; dx = 0; }, { passive: true });
  detail.addEventListener('touchmove', (e) => {
    if (x0 === null) return; dx = Math.max(0, e.touches[0].clientX - x0);
    detail.classList.add('drag'); detail.style.transform = `translateX(${dx}px)`;
  }, { passive: true });
  detail.addEventListener('touchend', () => {
    if (x0 === null) return; x0 = null; detail.classList.remove('drag'); detail.style.transform = '';
    if (dx > innerWidth / 3) history.back();
  });
}

// ---------- 起動 ----------
await load();
const m = location.pathname.match(/^\/t\/([^/]+)/);
if (m) { history.replaceState(null, '', '/'); history.pushState({}, '', location.pathname.replace(/^\/$/, `/t/${m[1]}`)); openTopic(decodeURIComponent(m[1]), false); }
addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
