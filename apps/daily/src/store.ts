// 1人分の日次マップ。マップの保存と API は mindmap-server（packages/mindmap-server）に任せ、ここは紐付けだけを持つ。
// やること（ToDo）はマップのノードとして持つ。前の ToDo の表（todos・days）は消さずに残してあるが、もう読み書きしない（2026-12-21）。
//
// - /api/mindmap/...     <mind-map> の保存（httpStore が呼ぶ）。マップ名は daily-2026-11-27
// - GET    /api/links?day=                       その日（か long）のノードとプロジェクト・スレッドの紐付け
// - PUT    /api/links    {day, node, project, title?, url?, status}   紐付けを置く（同じノードは上書き）
// - DELETE /api/links    {day, node}            紐付けを外す
import { DurableObject } from 'cloudflare:workers';
import { MindmapMaps, HttpError, json, readJson } from '@t-nakatani/mindmap-server';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function day(v: unknown): string {
  const s = String(v ?? '');
  if (!DAY.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z'))) throw new HttpError(400, `日付は 2026-11-27 の形で書いてください: ${s}`);
  return s;
}

export type LinkStatus = 'wait' | 'work' | 'done';
export interface Link { day: string; node: string; project: string; title: string; url: string | null; status: LinkStatus; updatedAt: string }
type LinkRow = { day: string; node: string; project: string; title: string; url: string | null; status: LinkStatus; updated_at: string };
const STATUSES: LinkStatus[] = ['wait', 'work', 'done'];
const linkDay = (v: unknown) => (v === 'long' ? 'long' : day(v));
function short(v: unknown, what: string, max: number, required = true): string {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (required && !s) throw new HttpError(400, `${what}が空です`);
  if (s.length > max) throw new HttpError(400, `${what}は ${max} 文字までです`);
  return s;
}
function linkUrl(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^https:\/\//.test(s) || s.length > 2000) throw new HttpError(400, 'URL は https:// で始まるものだけです');
  return s;
}
const toLink = (r: LinkRow): Link => ({ day: r.day, node: r.node, project: r.project, title: r.title, url: r.url, status: r.status, updatedAt: r.updated_at });

export class DailyStore extends DurableObject<Env> {
  sql: SqlStorage;
  maps: MindmapMaps;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.maps = new MindmapMaps(ctx);
    // マップのノードと Claude のプロジェクト・スレッドの紐付け（day は日付か long）
    this.sql.exec(`CREATE TABLE IF NOT EXISTS links (
      day TEXT NOT NULL, node TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', url TEXT,
      status TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (day, node))`);
  }

  links(d: string): Link[] {
    return this.sql.exec<LinkRow>('SELECT * FROM links WHERE day = ? ORDER BY updated_at', d).toArray().map(toLink);
  }


  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p.startsWith('/api/mindmap/')) return this.maps.handle(request, p.slice('/api/mindmap'.length));
    try {
      if (p === '/api/links') {
        if (request.method === 'GET') {
          const d = linkDay(url.searchParams.get('day'));
          return json(200, { day: d, links: this.links(d) });
        }
        const body = await readJson(request);
        const d = linkDay(body.day);
        const node = short(body.node, 'ノード', 64);
        if (request.method === 'PUT') {
          const status = String(body.status ?? 'work') as LinkStatus;
          if (!STATUSES.includes(status)) throw new HttpError(400, `状態は ${STATUSES.join('・')} のどれかです`);
          this.sql.exec(`INSERT INTO links (day, node, project, title, url, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (day, node) DO UPDATE SET project = excluded.project, title = excluded.title, url = excluded.url,
            status = excluded.status, updated_at = excluded.updated_at`,
            d, node, short(body.project, 'プロジェクト', 100), short(body.title, 'スレッド名', 200, false), linkUrl(body.url), status, new Date().toISOString());
          return json(200, { day: d, links: this.links(d) });
        }
        if (request.method === 'DELETE') {
          this.sql.exec('DELETE FROM links WHERE day = ? AND node = ?', d, node);
          return json(200, { day: d, links: this.links(d) });
        }
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, ...e.body });
      return json(400, { error: String((e as Error).message || e) });
    }
  }

  async webSocketMessage() { /* 画面からは ping しか来ない（自動で pong を返す） */ }
  async webSocketClose(ws: WebSocket, code: number) { try { ws.close(code, 'closed'); } catch { /* もう閉じている */ } }
}
