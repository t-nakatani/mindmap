// MCP Apps の画面（page/app.html・app.js）を1ファイルの HTML にまとめ、public/assets/mcp-app.html に置く。
// Claude の中では外のファイルを読めないので、スクリプトも見た目も中に入れる。色とボタンの見た目はページ（public/index.html）の <style> をそのまま使う。
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const at = path => new URL(path, import.meta.url);
const { outputFiles } = await build({
  entryPoints: [at('app.js').pathname], bundle: true, format: 'esm', target: 'es2022', minify: true, write: false,
});
const style = (await readFile(at('../public/index.html'), 'utf8')).match(/<style>([\s\S]*?)<\/style>/)[1];
const html = (await readFile(at('app.html'), 'utf8'))
  .replace('/* PAGE_STYLE */', () => style)
  .replace('/* SCRIPT */', () => outputFiles[0].text);
await mkdir(at('../public/assets/'), { recursive: true });
await writeFile(at('../public/assets/mcp-app.html'), html);
