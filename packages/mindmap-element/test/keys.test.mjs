// <mind-map> のキー操作を、ヘッドレスの Chromium で確かめる。  npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
let browser, bundle;

before(async () => {
  const out = await build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: 'MindMap', write: false, logLevel: 'warning' });
  bundle = out.outputFiles[0].text;
  browser = await chromium.launch();
});
after(() => browser?.close());

async function open(attrs = '') {
  const page = await browser.newPage();
  await page.setContent(`<input id="outside"><mind-map id="map" ${attrs} style="display:block;height:500px"></mind-map>`);
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    MindMap.defineMindMap();
    const m = document.getElementById('map');
    m.store = MindMap.memoryStore();
    window.m = m;
  });
  await page.waitForFunction(() => m.map.nodes.length === 1);
  const count = () => page.evaluate(() => m.map.nodes.length);
  const editing = () => page.evaluate(() => getComputedStyle(m.shadowRoot.getElementById('editor')).display !== 'none');
  // 人の打鍵のあいだに描画が挟まる状態にする（隠した入力欄からフォーカスが抜けるのは描画のとき）
  const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return { page, count, editing, settle };
}

test('Enter で入力を終えたあと、もう一度 Enter を押すと兄弟のノードが増える', async () => {
  const { page, count, editing, settle } = await open();
  await page.click('mind-map');
  await page.keyboard.press('Tab');           // 中心の子を足して入力を始める
  await page.keyboard.type('abc');
  await page.keyboard.press('Enter');         // 入力を終える
  await settle();
  assert.equal(await editing(), false);
  assert.equal(await count(), 2);
  await page.keyboard.press('Enter');         // 兄弟を足して入力を始める
  assert.equal(await count(), 3);
  assert.equal(await editing(), true);
  await page.close();
});

test('Esc で入力を取りやめたあとも、キーが部品に届く', async () => {
  const { page, count, settle } = await open();
  await page.click('mind-map');
  await page.keyboard.press('Tab');
  await page.keyboard.type('abc');
  await page.keyboard.press('Enter');
  await settle();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');        // 空の新しいノードは消える
  await settle();
  assert.equal(await count(), 2);
  await page.keyboard.press('Enter');
  assert.equal(await count(), 3);
  await page.close();
});

test('入力中にページのほかの入力欄を押したら、フォーカスはそこに残る', async () => {
  const { page } = await open();
  await page.click('mind-map');
  await page.keyboard.press('Tab');
  await page.keyboard.type('abc');
  await page.click('#outside');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'outside');
  await page.close();
});

// 中心の子を3つ、キーで足す（Tab で中心の子を足して入力し、Esc で選択を外し、Tab で中心を選び直す）
async function addThree(page, settle) {
  await page.click('mind-map');
  for (const t of ['a', 'b', 'c']) {
    await page.keyboard.press('Tab');
    await page.keyboard.type(t);
    await page.keyboard.press('Enter');
    await settle();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
  }
  return page.evaluate(() => m.map.nodes.filter(n => n.parentId).map(n => n.side));
}

test('default-layout="right" なら、中心の子はすべて右に足される', async () => {
  const { page, settle } = await open('default-layout="right"');
  assert.deepEqual(await addThree(page, settle), ['right', 'right', 'right']);
  assert.equal(await page.evaluate(() => m.map.nodes.find(n => !n.parentId).layout), 'right');
  await page.close();
});

test('default-layout が無ければ、中心の子は左右に振り分けられる', async () => {
  const { page, settle } = await open();
  const sides = await addThree(page, settle);
  assert.ok(sides.includes('left') && sides.includes('right'), String(sides));
  await page.close();
});

// 中心 → a → b の形を作り、a を選ぶ
async function openPair() {
  const o = await open();
  await o.page.click('mind-map');
  await o.page.keyboard.press('Tab'); await o.page.keyboard.type('a');
  await o.page.keyboard.press('Tab'); await o.page.keyboard.type('b');
  await o.page.keyboard.press('Enter'); await o.settle();
  await o.page.keyboard.press('ArrowLeft');
  const done = () => o.page.evaluate(() => Object.fromEntries(m.map.nodes.filter(n => n.parentId).map(n => [n.text, !!n.done])));
  return { ...o, done };
}

test('⇧Enter で下のノードごと完了になり、もう一度でそのノードだけ戻る。⌘Z で1回で戻る', async () => {
  const { page, count, done } = await openPair();
  await page.keyboard.press('Shift+Enter');
  assert.deepEqual(await done(), { a: true, b: true });
  assert.equal(await count(), 3);             // 兄弟は増えない
  await page.keyboard.press('Shift+Enter');
  assert.deepEqual(await done(), { a: false, b: true });
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  assert.deepEqual(await done(), { a: false, b: false });
  await page.close();
});

test('○ を押すと完了、チェックを押すと戻る。続けて押しても入力は始まらない', async () => {
  const { page, done, editing } = await openPair();
  const at = sel => page.evaluate(s => {
    const g = [...m.shadowRoot.querySelectorAll('.node')].find(g => g.querySelector('.label').textContent === 'b');
    const r = g.querySelector(s).getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }, sel);
  await page.waitForTimeout(600);
  await page.mouse.click(...await at('.pick circle'));
  assert.deepEqual(await done(), { a: false, b: true });
  await page.waitForTimeout(600);
  await page.mouse.dblclick(...await at('.done-mark circle'));
  assert.equal(await editing(), false);
  await page.close();
});

test('中心ノードは ⇧Enter で完了にならない', async () => {
  const { page, count } = await open();
  await page.click('mind-map');
  await page.keyboard.press('Shift+Enter');
  assert.equal(await count(), 1);
  assert.equal(await page.evaluate(() => !!m.map.nodes[0].done), false);
  await page.close();
});
