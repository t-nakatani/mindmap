// 道具（tools.ts・app.ts）が共に使う部分。
import { todayTokyo } from '../../ui/shared/days.ts';

// 日付をまたいで続く長期マップ（daily-long）は、日付の代わりに long で指す
export const MAP_DAY = { type: 'string', description: '日付（YYYY-MM-DD）か long（長期マップ）。省くと今日（東京）' };

/** 人に見せる失敗。isError の返事になる */
export class ToolError extends Error {}

/** 道具の返事。data があれば structuredContent としても返す（画面が読む） */
export type Reply = string | { text: string; data: Record<string, unknown> };
export type Args = Record<string, any>;
/** その人の Durable Object へ API を投げる関数 */
export type Store = (path: string, init?: RequestInit) => Promise<Response>;

export const mapPath = (day: string, api = 'map') => `/api/mindmap/${api}?name=daily-${day}`;
export const dayOf = (a: Args): string => (typeof a.day === 'string' && a.day ? a.day : todayTokyo());

export async function body(r: Response): Promise<any> {
  const data = await r.json().catch(() => ({})) as any;
  if (!r.ok) throw new ToolError(data.error || `失敗しました（${r.status}）`);
  return data;
}
export const send = (store: Store, method: string, path: string, json: unknown) =>
  store(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) });
