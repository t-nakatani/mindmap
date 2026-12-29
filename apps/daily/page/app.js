// Claude の会話の中に出すマップの画面（MCP Apps）。道具 map_open が出す。
// ページ（main.js）との違いは保存の通り道だけで、HTTP の代わりに MCP の道具（map_load・map_save・link_meta）を Claude 経由で呼ぶ。
// ログインは要らない（コネクタの OAuth で本人が決まっている）。
import { App } from '@modelcontextprotocol/ext-apps';
import { defineMindMap } from '@t-nakatani/mindmap-element';
defineMindMap();

const SITE = 'https://daily-todo.tomoya-12.workers.dev';
const POLL_MS = 10000; // Claude やほかの画面での変更を読みに行く間隔
const $ = id => document.getElementById(id);
const map = $('map');
const WD = ['日', '月', '火', '水', '木', '金', '土'];
// 道具の「今日」と同じ、東京の日付
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const utc = day => new Date(day + 'T00:00:00Z');
const addDays = (day, n) => { const d = utc(day); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const label = day => { const d = utc(day); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WD[d.getUTCDay()]}）`; };

const app = new App({ name: 'daily-todo-map', version: '1.0.0' }, { availableDisplayModes: ['inline', 'fullscreen'] });

async function tool(name, args) {
  const r = await app.callServerTool({ name, arguments: args });
  if (r.isError || !r.structuredContent) throw new Error(r.content?.[0]?.text || '返事がありません');
  return r.structuredContent;
}

// ---------- 知らせ ----------
// 今の日の知らせと、別の日へ移ったあとに保存できなかった分（日 → 書きかけ）。後者は、送り直せるまで出しておく
let now = null;
const unsent = new Map();
function drawNotice() {
  const [day, left] = unsent.entries().next().value || [];
  const n = left ? { text: `${day === 'long' ? '長期マップ' : label(day)}の変更を保存できませんでした: ${left.why}`, again: () => (day === current && !map.store ? show(day) : resend(day)) } : now;
  $('notice').hidden = !n;
  $('notice-text').textContent = n?.text || '';
  $('retry').hidden = !n?.again;
  $('retry').onclick = n?.again || null;
}
function notice(text, again) { now = text ? { text, again: again && (() => { notice(''); again(); }) } : null; drawNotice(); }
async function resend(day) {
  const left = unsent.get(day);
  $('retry').disabled = true;
  try {
    const res = await tool('map_save', { day, baseVersion: left.baseVersion, map: left.map });
    if (unsent.get(day) === left) unsent.delete(day);
    if (res.conflict) notice(`${day === 'long' ? '長期マップ' : label(day)}は別の場所で先に更新されていたので、その最新を残しました`);
  } catch (e) { left.why = e.message; }
  $('retry').disabled = false;
  drawNotice();
}

// ---------- 保存（<mind-map> の store） ----------
// 日ごとの、返事を待っている保存。日を離れるときは <mind-map> が返事のあとに続きを送るので、続きが無くなるまで待つ
const saving = new Map();
async function settle(day) {
  while (saving.has(day)) { await saving.get(day); await new Promise(r => setTimeout(r)); }
}
let onScreen = true;
new IntersectionObserver(es => { onScreen = es.at(-1).isIntersecting; }).observe(map);

function toolStore(day, first) {
  let known = first.version;
  const store = {
    async load() { return first.map ? { map: first.map, version: first.version } : null; },
    save(m, baseVersion) {
      const sent = store.send(m, baseVersion).finally(() => { if (saving.get(day) === sent) saving.delete(day); });
      saving.set(day, sent);
      return sent;
    },
    async send(m, baseVersion) {
      try {
        const res = await tool('map_save', { day, baseVersion, map: m });
        known = Math.max(known, res.version);
        if (map.store === store) notice(res.conflict ? 'ほかで先に更新されていたので、最新を読み込みました。直前の変更は入っていないので、もう一度お願いします' : '');
        else if (res.ok && unsent.delete(day)) drawNotice(); // 離れるときの続きの保存。先に送れなかった分も入っている
        return res;
      } catch (e) {
        if (map.store !== store) { unsent.set(day, { map: m, baseVersion, why: e.message }); drawNotice(); } // もう別の日を見ている
        else notice(`保存できませんでした: ${e.message}`, () => map.flush());
        return { error: e.message };
      }
    },
    subscribe(cb) {
      let busy = false, closed = false;
      const poll = async () => {
        if (busy || document.hidden || !onScreen) return;
        busy = true;
        try {
          const got = await tool('map_load', { day, known });
          if (closed) return; // 待っている間に別の日へ移った。版番号は日ごとなので、混ぜると前の日のマップが出てしまう
          if (got.map && got.version > known) { known = got.version; cb(got); }
        } catch { /* 次の回でまた読む */ } finally { busy = false; }
      };
      const timer = setInterval(poll, POLL_MS);
      document.addEventListener('visibilitychange', poll);
      map.addEventListener('pointerenter', poll); // 触る直前に最新にして、ぶつかりを減らす
      return () => { closed = true; clearInterval(timer); document.removeEventListener('visibilitychange', poll); map.removeEventListener('pointerenter', poll); };
    },
    // アイコンと画像は外のサイトにあって Claude の中では読めないので、題名だけ使う
    async unfurl(url) { return { ...await tool('link_meta', { url }), icon: null, image: null }; },
  };
  return store;
}

// ---------- 日付 ----------
let current = null, lastDay = null, turn = 0;
async function show(day) {
  const mine = ++turn;
  if (day !== 'long') lastDay = day;
  current = day;
  const long = day === 'long';
  $('tab-day').setAttribute('aria-selected', String(!long));
  $('tab-long').setAttribute('aria-selected', String(long));
  $('prev').disabled = $('next').disabled = long;
  $('today').hidden = long;
  if (day === today()) $('today').setAttribute('aria-current', 'date'); else $('today').removeAttribute('aria-current');
  $('title').textContent = long ? '長期マップ' : label(day);
  notice('');
  map.store = null; // 書きかけは前の日へ送られる
  map.style.visibility = 'hidden'; // 読み終わるまで、前の日のマップを触れないようにする
  // この日の保存が残っていたら、先に片付ける。送れないうちは、古い内容の上に編集しないようマップを出さない
  await settle(day);
  if (mine === turn && unsent.has(day)) await resend(day);
  if (mine !== turn || unsent.has(day)) return;
  try {
    const first = await tool('map_load', { day });
    if (mine !== turn) return;
    map.setAttribute('root-title', long ? '長期' : label(day));
    map.store = toolStore(day, first);
    map.style.visibility = '';
  } catch (e) {
    if (mine === turn) notice(`読み込めませんでした: ${e.message}`, () => show(day));
  }
}
$('tab-long').onclick = () => { if (current !== 'long') show('long'); };
$('tab-day').onclick = () => { if (current === 'long') show(lastDay || today()); };
$('prev').onclick = () => show(addDays(current, -1));
$('next').onclick = () => show(addDays(current, 1));
$('today').onclick = () => { if (current !== today()) show(today()); };

// ---------- リンク。枠の中からは直接開けないので、Claude に開いてもらう ----------
const openUrl = url => { app.openLink({ url }).catch(() => {}); };
window.open = url => { openUrl(String(url)); return null; };
document.addEventListener('click', e => {
  const a = e.composedPath().find(n => n instanceof HTMLAnchorElement && n.href);
  if (a) { e.preventDefault(); openUrl(a.href); }
});
$('browser').onclick = () => openUrl(`${SITE}/${current || 'today'}`);
$('expand').onclick = () => app.requestDisplayMode({ mode: 'fullscreen' }).catch(() => {});

// ---------- Claude の見た目と大きさに合わせる ----------
// 色は prefers-color-scheme で切り替わる作りなので、OS ではなく Claude の明暗に合うよう、その条件を書き換える
const darkRules = [document, map.shadowRoot].flatMap(root => [...root.styleSheets]).flatMap(s => [...s.cssRules])
  .filter(r => r instanceof CSSMediaRule && r.media.mediaText.includes('prefers-color-scheme'));
let full = null;
function fitHost() {
  const c = app.getHostContext() || {};
  if (c.theme) for (const r of darkRules) r.media.mediaText = c.theme === 'dark' ? 'all' : 'not all';
  const now = c.displayMode === 'fullscreen';
  document.body.classList.toggle('full', now);
  map.shadowRoot.getElementById('edit-bar').hidden = !now; // 会話の中は低いので、配置などのツールバーは大きく開いたときだけ出す
  const h = c.containerDimensions?.height;
  if (now && h) document.body.style.setProperty('--app-height', `${h}px`); else document.body.style.removeProperty('--app-height');
  const i = c.safeAreaInsets;
  document.body.style.padding = i ? `${i.top}px ${i.right}px ${i.bottom}px ${i.left}px` : '';
  $('expand').hidden = now || !c.availableDisplayModes?.includes('fullscreen');
  if (full !== null && full !== now && map.store) requestAnimationFrame(() => map.fit());
  full = now;
}
app.addEventListener('hostcontextchanged', fitHost);
app.addEventListener('toolresult', r => {
  const day = r.structuredContent?.day;
  if (day) show(day); else notice(r.content?.[0]?.text || 'マップを開けませんでした', () => show(today()));
});
// 閉じる前に、書きかけまで送り終える
app.onteardown = async () => { const day = current; map.store = null; await settle(day); return {}; };
await app.connect();
fitHost();
