// 日次マップのページ。部品は npm パッケージとして読み、esbuild で public/assets/main.js にまとめる（npm run page）。
import { defineMindMap, httpStore } from '@t-nakatani/mindmap-element';
defineMindMap();

const $ = id => document.getElementById(id);
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const localDay = (d = new Date()) => d.toLocaleDateString('sv-SE');
const addDays = (day, n) => { const d = new Date(day + 'T00:00:00'); d.setDate(d.getDate() + n); return localDay(d); };
const label = day => { const d = new Date(day + 'T00:00:00'); return `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`; };
// /2026-12-01 はその日。/today（と /）は今日の日付のページの別名で、日付が変わればその日を開く。
// /long は日付をまたいで続く長期マップ（マップ名 daily-long）。
const dayFromPath = () => (/^\/(\d{4}-\d{2}-\d{2})$/.exec(location.pathname) || [])[1] || localDay();
const longFromPath = () => /^\/long\/?$/.test(location.pathname);
const onToday = () => !longFromPath() && !/^\/\d{4}-\d{2}-\d{2}$/.test(location.pathname);

let day = dayFromPath(), long = longFromPath();
const map = $('map');

// マップの高さ（覚えておく）
try { const h = localStorage.getItem('daily.mapHeight'); if (h) map.style.setProperty('--map-height', h + 'px'); } catch {}
$('resize').addEventListener('pointerdown', e => {
  const startY = e.clientY, startH = map.getBoundingClientRect().height;
  $('resize').setPointerCapture(e.pointerId);
  const move = ev => map.style.setProperty('--map-height', Math.max(200, Math.min(900, startH + ev.clientY - startY)) + 'px');
  const up = () => {
    $('resize').removeEventListener('pointermove', move);
    try { localStorage.setItem('daily.mapHeight', String(Math.round(map.getBoundingClientRect().height))); } catch {}
  };
  $('resize').addEventListener('pointermove', move);
  $('resize').addEventListener('pointerup', up, { once: true });
});

function show() {
  const today = localDay();
  $('tab-day').setAttribute('aria-selected', String(!long));
  $('tab-long').setAttribute('aria-selected', String(long));
  $('prev').disabled = $('next').disabled = long;
  $('today').hidden = long;
  if (long) {
    $('title').textContent = '長期マップ';
    document.title = '長期マップ — Daily';
    map.setAttribute('root-title', '長期');
    map.store = httpStore({ base: '/api/mindmap', name: 'daily-long' });
    return;
  }
  $('title').textContent = label(day);
  document.title = `${label(day)} — Daily`;
  $('today').toggleAttribute('aria-current', day === today);
  if (day === today) $('today').setAttribute('aria-current', 'date');
  map.setAttribute('root-title', label(day));
  map.store = httpStore({ base: '/api/mindmap', name: `daily-${day}` });
}
function go(next, path = '/' + next) {
  if (!long && next === day && location.pathname === path) return;
  const same = !long && next === day;
  day = next; long = false;
  history.pushState(null, '', path);
  if (!same) show();
}
function goLong() {
  if (long) return;
  map.flush?.();
  long = true;
  history.pushState(null, '', '/long');
  show();
}
$('tab-long').onclick = goLong;
// 今日のタブは、長期を開く前に見ていた日へ戻る（今日なら /today）
$('tab-day').onclick = () => { if (long) go(day, day === localDay() ? '/today' : '/' + day); };
$('prev').onclick = () => go(addDays(day, -1));
$('next').onclick = () => go(addDays(day, 1));
$('today').onclick = () => go(localDay(), '/today');
addEventListener('popstate', () => { day = dayFromPath(); long = longFromPath(); show(); });
// [ と ] で日を動かす（マップの中では効かない）
addEventListener('keydown', e => {
  const t = e.composedPath()[0];
  if (e.metaKey || e.ctrlKey || e.altKey || t.closest?.('input, textarea, [contenteditable], mind-map') || t === map) return;
  if (long) return;
  if (e.key === '[') go(addDays(day, -1));
  if (e.key === ']') go(addDays(day, 1));
});
addEventListener('pagehide', () => map.flush?.());
// /today を開いたまま日付が変わったら、新しい今日へ移る
function followToday() { if (onToday() && localDay() !== day) { day = localDay(); show(); } }
addEventListener('focus', followToday);
document.addEventListener('visibilitychange', () => { if (!document.hidden) followToday(); });
setInterval(followToday, 60000);
show();
