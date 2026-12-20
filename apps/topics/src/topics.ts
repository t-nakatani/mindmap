// トピックの形と操作。Durable Object（src/store.ts）と試験（test/）の両方から使う。
// SQL は「クエリと値を渡すと行の配列を返す関数」だけを受け取るので、DO の ctx.storage.sql でも node:sqlite でも動く。
//
// トピックは Claude のスレッドのような1件の話題。通話をまたいで続き、状態は4つ:
//   me（要対応：自分が動く） / wait（検討中） … 進行中
//   done（決定） / drop（見送り）              … 終わった
// 話題が出た通話ごとに「経緯」（mentions）を1行足す。終わったトピックに経緯が足されると、検討中に戻る。

export type State = 'me' | 'wait' | 'done' | 'drop';
export const STATES: State[] = ['me', 'wait', 'done', 'drop'];
export const isOpen = (s: State) => s === 'me' || s === 'wait';

export interface Mention { id: number; at: string; call: string; quote: string; what: string }
export interface Topic {
  id: string; title: string; state: State; conclusion: string; next: string; threadUrl: string | null;
  createdAt: string; updatedAt: string; lastAt: string; mentions: number;
}
export interface TopicDetail extends Topic { log: Mention[] }

export type Sql = (query: string, ...values: (string | number | null)[]) => Record<string, any>[];

export class TopicError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function migrate(sql: Sql) {
  sql(`CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, conclusion TEXT NOT NULL DEFAULT '',
    next TEXT NOT NULL DEFAULT '', thread_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_at TEXT NOT NULL)`);
  sql(`CREATE TABLE IF NOT EXISTS mentions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, topic_id TEXT NOT NULL, at TEXT NOT NULL, call TEXT NOT NULL DEFAULT '',
    quote TEXT NOT NULL, what TEXT NOT NULL DEFAULT '')`);
  sql(`CREATE INDEX IF NOT EXISTS mentions_topic ON mentions (topic_id, at)`);
}

// ---------- 入力の確かめ ----------
function str(v: unknown, what: string, max: number, required = false): string {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (required && !s) throw new TopicError(400, `${what}が空です`);
  if (s.length > max) throw new TopicError(400, `${what}は ${max} 文字までです`);
  return s;
}
function state(v: unknown): State {
  if (!STATES.includes(v as State)) throw new TopicError(400, `状態は ${STATES.join('・')} のどれかです: ${String(v)}`);
  return v as State;
}
function url(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^https:\/\//.test(s) || s.length > 2000) throw new TopicError(400, 'URL は https:// で始まるものだけです');
  return s;
}
function time(v: unknown, now: string): string {
  if (v === undefined || v === null || v === '') return now;
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw new TopicError(400, `時刻は ISO 8601 で書いてください: ${String(v)}`);
  return new Date(t).toISOString();
}

// ---------- 読む ----------
const toTopic = (r: Record<string, any>): Topic => ({
  id: r.id, title: r.title, state: r.state, conclusion: r.conclusion, next: r.next, threadUrl: r.thread_url ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at, lastAt: r.last_at, mentions: Number(r.mentions ?? 0),
});
const SELECT = `SELECT t.*, (SELECT COUNT(*) FROM mentions m WHERE m.topic_id = t.id) AS mentions FROM topics t`;

export function list(sql: Sql): { open: Topic[]; done: Topic[] } {
  const all = sql(`${SELECT} ORDER BY t.last_at DESC, t.id`).map(toTopic);
  return { open: all.filter(t => isOpen(t.state)), done: all.filter(t => !isOpen(t.state)) };
}

export function get(sql: Sql, id: string): TopicDetail {
  const row = sql(`${SELECT} WHERE t.id = ?`, id)[0];
  if (!row) throw new TopicError(404, `トピックがありません: ${id}`);
  const log = sql(`SELECT id, at, call, quote, what FROM mentions WHERE topic_id = ? ORDER BY at DESC, id DESC`, id)
    .map(r => ({ id: Number(r.id), at: r.at, call: r.call, quote: r.quote, what: r.what }));
  return { ...toTopic(row), log };
}

// ---------- 書く ----------
export interface MentionInput { at?: string; call?: string; quote: string; what?: string }
export interface UpsertInput {
  id?: string; title?: string; state?: State; conclusion?: string; next?: string; threadUrl?: string | null; mention?: MentionInput;
}

const newId = () => 't' + crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), '').slice(0, 10);

/**
 * トピックを作るか直す。id があればそれを、無ければ同じ題名のトピックを直し、どちらも無ければ作る。
 * 渡さなかった欄はそのまま。mention を渡すと経緯を1行足す（終わったトピックは、state を渡さなければ検討中に戻る）。
 */
export function upsert(sql: Sql, input: UpsertInput, now = new Date().toISOString()): TopicDetail {
  let id = input.id ? str(input.id, 'id', 40, true) : '';
  if (id && !sql(`SELECT 1 FROM topics WHERE id = ?`, id).length) throw new TopicError(404, `トピックがありません: ${id}`);
  const title = input.title === undefined ? undefined : str(input.title, '題名', 80, true);
  if (!id && title) id = (sql(`SELECT id FROM topics WHERE title = ?`, title)[0]?.id as string) ?? '';
  const st = input.state === undefined ? undefined : state(input.state);
  const conclusion = input.conclusion === undefined ? undefined : str(input.conclusion, '結論', 400);
  const next = input.next === undefined ? undefined : str(input.next, '次にやること', 200);
  const threadUrl = input.threadUrl === undefined ? undefined : url(input.threadUrl);
  const m = input.mention ? {
    at: time(input.mention.at, now), call: str(input.mention.call, '通話の名前', 80),
    quote: str(input.mention.quote, '話した一言', 120, true), what: str(input.mention.what, '経緯の説明', 300),
  } : null;

  if (!id) {
    if (!title) throw new TopicError(400, '新しいトピックには題名が要ります');
    id = newId();
    const at = m?.at ?? now;
    sql(`INSERT INTO topics (id, title, state, conclusion, next, thread_url, created_at, updated_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, title, st ?? 'wait', conclusion ?? '', next ?? '', threadUrl ?? null, now, now, at);
  } else {
    const cur = sql(`SELECT state FROM topics WHERE id = ?`, id)[0];
    const reopen = m && st === undefined && !isOpen(cur.state as State) ? 'wait' : undefined;
    const set: string[] = [], vals: (string | null)[] = [];
    const put = (col: string, v: string | null | undefined) => { if (v !== undefined) { set.push(`${col} = ?`); vals.push(v); } };
    put('title', title); put('state', st ?? reopen); put('conclusion', conclusion); put('next', next); put('thread_url', threadUrl);
    put('updated_at', now);
    sql(`UPDATE topics SET ${set.join(', ')} WHERE id = ?`, ...vals, id);
  }
  if (m) {
    sql(`INSERT INTO mentions (topic_id, at, call, quote, what) VALUES (?, ?, ?, ?, ?)`, id, m.at, m.call, m.quote, m.what);
    sql(`UPDATE topics SET last_at = MAX(last_at, ?) WHERE id = ?`, m.at, id);
  }
  return get(sql, id);
}

/** 画面のスワイプから。進行中⇄終わった。 */
export function setState(sql: Sql, id: string, s: unknown, now = new Date().toISOString()): TopicDetail {
  const st = state(s);
  if (!sql(`SELECT 1 FROM topics WHERE id = ?`, id).length) throw new TopicError(404, `トピックがありません: ${id}`);
  sql(`UPDATE topics SET state = ?, updated_at = ? WHERE id = ?`, st, now, id);
  return get(sql, id);
}

export function remove(sql: Sql, id: string) {
  if (!sql(`SELECT 1 FROM topics WHERE id = ?`, id).length) throw new TopicError(404, `トピックがありません: ${id}`);
  sql(`DELETE FROM mentions WHERE topic_id = ?`, id);
  sql(`DELETE FROM topics WHERE id = ?`, id);
}
