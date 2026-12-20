// 1人分のトピック。中身の操作は src/topics.ts にあり、ここは HTTP の口と SQLite のつなぎだけ。
//
// - GET    /api/topics           進行中と終わったの一覧 {open, done}
// - GET    /api/topics/:id       1件と経緯
// - POST   /api/topics           作るか直す（MCP の topic_upsert が使う）。本文は topics.ts の UpsertInput
// - PATCH  /api/topics/:id       {state}  画面のスワイプ（進行中⇄終わった）
// - DELETE /api/topics/:id       消す（MCP の topic_delete が使う）
import { DurableObject } from 'cloudflare:workers';
import { migrate, list, get, upsert, setState, remove, TopicError, type Sql } from './topics.ts';

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export class TopicStore extends DurableObject<Env> {
  sql: Sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = (q, ...v) => ctx.storage.sql.exec(q, ...v).toArray() as Record<string, any>[];
    migrate(this.sql);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/api\/topics(?:\/([A-Za-z0-9_-]{1,40}))?\/?$/);
    if (!m) return json({ error: 'ありません' }, 404);
    const id = m[1];
    try {
      const body = async () => { try { return await request.json() as Record<string, any>; } catch { throw new TopicError(400, '本文が JSON ではありません'); } };
      if (!id && request.method === 'GET') return json(list(this.sql));
      if (!id && request.method === 'POST') return json(upsert(this.sql, await body()));
      if (id && request.method === 'GET') return json(get(this.sql, id));
      if (id && request.method === 'PATCH') return json(setState(this.sql, id, (await body()).state));
      if (id && request.method === 'DELETE') { remove(this.sql, id); return json({ ok: true }); }
      return json({ error: 'この操作は受けません' }, 405);
    } catch (e) {
      if (e instanceof TopicError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
}
