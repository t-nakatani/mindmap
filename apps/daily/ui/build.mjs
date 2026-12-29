// 画面をまとめて public/ に置く（npm run page）。public/ は中身ごと作り直せるので、コミットしない。
// - ui/web     → public/index.html と public/assets/main.js
// - ui/mcp-app → public/assets/mcp-app.html。Claude の中では外のファイルを読めないので、スクリプトも中に入れて1ファイルにする
// ui/shared の見た目（base.css）と日付の行（day-nav.html）は、両方の HTML の目印のところに入れる。
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const at = path => fileURLToPath(new URL(path, import.meta.url));
const read = path => readFile(at(path), 'utf8');
const options = { bundle: true, format: 'esm', target: 'es2022', minify: true };

async function page(path, extra = {}) {
  const parts = { '/* shared/base.css */': await read('shared/base.css'), '<!-- shared/day-nav.html -->': await read('shared/day-nav.html'), ...extra };
  let html = await read(path);
  for (const [mark, text] of Object.entries(parts)) {
    if (!html.includes(mark)) throw new Error(`${path} に ${mark} がありません`);
    html = html.replace(mark, () => text);
  }
  return html;
}

await mkdir(at('../public/assets'), { recursive: true });
await build({ ...options, entryPoints: [at('web/main.js')], sourcemap: true, outfile: at('../public/assets/main.js') });
await writeFile(at('../public/index.html'), await page('web/index.html'));

const app = await build({ ...options, entryPoints: [at('mcp-app/main.js')], write: false });
await writeFile(at('../public/assets/mcp-app.html'), await page('mcp-app/index.html', { '/* main.js */': app.outputFiles[0].text }));
