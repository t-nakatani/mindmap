// 日付の計算と呼び名。両方の画面と、MCP の道具（src/mcp）が使う。日付は YYYY-MM-DD、日付をまたぐ長期マップは long。
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const utc = (day: string) => new Date(day + 'T00:00:00Z');

/** 今日。timeZone を省くと、見ている端末の日付 */
export const today = (timeZone?: string) => new Date().toLocaleDateString('sv-SE', { timeZone });
/** エージェントと Claude の中の画面の「今日」 */
export const todayTokyo = () => today('Asia/Tokyo');
export function addDays(day: string, n: number): string {
  const d = utc(day);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** 12/29（火）。中心ノードの文字にも使う */
export function label(day: string): string {
  if (day === 'long') return '長期';
  const d = utc(day);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WD[d.getUTCDay()]}）`;
}
/** 画面の見出し */
export const heading = (day: string) => (day === 'long' ? '長期マップ' : label(day));
