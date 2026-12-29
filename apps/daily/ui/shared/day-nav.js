// 日付の行（day-nav.html）の動き。どの日を開くかは go で画面に任せ、draw で表示を合わせる。
import { addDays, heading } from './days.ts';

const $ = id => document.getElementById(id);

/**
 * @param {{ today: () => string, go: (day: string, from: 'tab' | 'step' | 'today') => void }} opts
 * @returns {(day: string) => void} 開いた日（か long）に表示を合わせる関数
 */
export function dayNav({ today, go }) {
  let current = null, lastDay = null; // lastDay は、長期を開く前に見ていた日
  $('tab-long').onclick = () => { if (current !== 'long') go('long', 'tab'); };
  $('tab-day').onclick = () => { if (current === 'long') go(lastDay || today(), 'tab'); };
  $('prev').onclick = () => go(addDays(current, -1), 'step');
  $('next').onclick = () => go(addDays(current, 1), 'step');
  $('today').onclick = () => go(today(), 'today');
  return day => {
    const long = day === 'long';
    current = day;
    if (!long) lastDay = day;
    $('tab-day').setAttribute('aria-selected', String(!long));
    $('tab-long').setAttribute('aria-selected', String(long));
    $('prev').disabled = $('next').disabled = long;
    $('today').hidden = long;
    if (day === today()) $('today').setAttribute('aria-current', 'date'); else $('today').removeAttribute('aria-current');
    $('title').textContent = heading(day);
  };
}
