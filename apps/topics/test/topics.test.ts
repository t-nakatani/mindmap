// node --experimental-sqlite --experimental-strip-types --test apps/topics/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, list, get, upsert, setState, remove, TopicError, type Sql } from '../src/topics.ts';

function db(): Sql {
  const d = new DatabaseSync(':memory:');
  return (q, ...v) => {
    const st = d.prepare(q);
    return /^\s*(SELECT|WITH)/i.test(q) ? st.all(...v) as Record<string, any>[] : (st.run(...v), []);
  };
}

test('作って一覧に出る。既定は検討中', () => {
  const sql = db(); migrate(sql);
  const t = upsert(sql, { title: 'リスク判定を1か所に', mention: { quote: 'ゲートが散らばっている', at: '2026-12-19T05:30:00Z', call: '通話 24分' } }, '2026-12-19T06:00:00Z');
  assert.equal(t.state, 'wait');
  assert.equal(t.log.length, 1);
  assert.equal(t.lastAt, '2026-12-19T05:30:00.000Z');
  const l = list(sql);
  assert.equal(l.open.length, 1);
  assert.equal(l.done.length, 0);
  assert.equal(l.open[0].mentions, 1);
});

test('同じ題名は同じトピックを直し、経緯が足される', () => {
  const sql = db(); migrate(sql);
  const a = upsert(sql, { title: 'A', mention: { quote: '一言1', at: '2026-12-18T00:00:00Z' } });
  const b = upsert(sql, { title: 'A', state: 'me', next: '決める', mention: { quote: '一言2', at: '2026-12-19T00:00:00Z' } });
  assert.equal(a.id, b.id);
  assert.equal(b.state, 'me');
  assert.equal(b.next, '決める');
  assert.deepEqual(b.log.map(m => m.quote), ['一言2', '一言1']);
});

test('渡さない欄はそのまま', () => {
  const sql = db(); migrate(sql);
  const a = upsert(sql, { title: 'A', conclusion: '結論', next: '次' });
  const b = upsert(sql, { id: a.id, state: 'me' });
  assert.equal(b.conclusion, '結論');
  assert.equal(b.next, '次');
});

test('終わったトピックに経緯が足されると検討中に戻る。state を渡せばそれに従う', () => {
  const sql = db(); migrate(sql);
  const a = upsert(sql, { title: 'A', state: 'done' });
  assert.equal(list(sql).done.length, 1);
  assert.equal(upsert(sql, { id: a.id, mention: { quote: 'また出た' } }).state, 'wait');
  setState(sql, a.id, 'drop');
  assert.equal(upsert(sql, { id: a.id, state: 'done', mention: { quote: '決着' } }).state, 'done');
});

test('一覧は最後に話した順', () => {
  const sql = db(); migrate(sql);
  upsert(sql, { title: '古い', mention: { quote: 'x', at: '2026-12-01T00:00:00Z' } });
  upsert(sql, { title: '新しい', mention: { quote: 'y', at: '2026-12-19T00:00:00Z' } });
  assert.deepEqual(list(sql).open.map(t => t.title), ['新しい', '古い']);
});

test('入力の誤りは 400、無い id は 404', () => {
  const sql = db(); migrate(sql);
  assert.throws(() => upsert(sql, {}), (e: TopicError) => e.status === 400);
  assert.throws(() => upsert(sql, { title: 'A', state: 'x' as any }), (e: TopicError) => e.status === 400);
  assert.throws(() => upsert(sql, { title: 'A', threadUrl: 'http://x' }), (e: TopicError) => e.status === 400);
  assert.throws(() => upsert(sql, { id: 'nope', title: 'A' }), (e: TopicError) => e.status === 404);
  assert.throws(() => get(sql, 'nope'), (e: TopicError) => e.status === 404);
});

test('消すと経緯ごと消える', () => {
  const sql = db(); migrate(sql);
  const a = upsert(sql, { title: 'A', mention: { quote: 'q' } });
  remove(sql, a.id);
  assert.equal(list(sql).open.length, 0);
  assert.equal(sql('SELECT COUNT(*) AS n FROM mentions')[0].n, 0);
});
