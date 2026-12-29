// MCP の口のうち、会話の中に出す画面（map_open と画面専用の道具）を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp } from '../src/mcp/index.ts';
import { memoryApi } from './memory-api.mjs';

function server(maps) {
  const store = memoryApi(maps);
  return async (method, params) => {
    const r = await handleMcp(new Request('https://x.test/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), store, async () => '<!doctype html>画面');
    return r.json();
  };
}
const tool = async (rpc, name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const map = text => ({ uid: 3, nodes: [
  { id: 'n1', text: '12/1', parentId: null, children: ['n2'], side: 'right', dx: 0, dy: 0, colorIndex: 0, collapsed: false },
  { id: 'n2', text, parentId: 'n1', children: [], side: 'right', dx: 0, dy: 0, colorIndex: 0, collapsed: false }], boards: [] });

test('map_open が指す画面を resources/read で読める', async () => {
  const rpc = server();
  const { tools } = (await rpc('tools/list')).result;
  const uri = tools.find(t => t.name === 'map_open')._meta.ui.resourceUri;
  const { contents } = (await rpc('resources/read', { uri })).result;
  assert.equal(contents[0].uri, uri);
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(contents[0].text, /画面/);
  assert.equal((await rpc('resources/list')).result.resources[0].uri, uri);
  assert.ok((await rpc('resources/read', { uri: 'ui://other' })).error);
});

test('画面専用の道具だけがエージェントに見えない', async () => {
  const { tools } = (await server()('tools/list')).result;
  const hidden = tools.filter(t => t._meta?.ui?.visibility && !t._meta.ui.visibility.includes('model')).map(t => t.name);
  assert.deepEqual(hidden, ['map_load', 'map_save', 'link_meta']);
});

test('map_open は日付を決めて返し、文字でも読める', async () => {
  const rpc = server({ 'daily-2026-12-01': map('買い物') });
  const got = await tool(rpc, 'map_open', { day: '2026-12-01' });
  assert.equal(got.structuredContent.day, '2026-12-01');
  assert.match(got.content[0].text, /買い物 {2}\(n2\)/);
  assert.match((await tool(rpc, 'map_open')).structuredContent.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await tool(rpc, 'map_open', { day: '../x' })).isError, true);
});

test('読む・書く・古い版で書くと最新が返る', async () => {
  const rpc = server();
  const day = 'long';
  assert.deepEqual((await tool(rpc, 'map_load', { day })).structuredContent, { day, version: 0, map: null });
  assert.deepEqual((await tool(rpc, 'map_save', { day, baseVersion: 0, map: map('一') })).structuredContent, { ok: true, version: 1 });
  assert.equal((await tool(rpc, 'map_load', { day })).structuredContent.map.nodes[1].text, '一');
  assert.deepEqual((await tool(rpc, 'map_load', { day, known: 1 })).structuredContent, { day, version: 1 });
  const late = (await tool(rpc, 'map_save', { day, baseVersion: 0, map: map('二') })).structuredContent;
  assert.equal(late.conflict, true);
  assert.equal(late.version, 1);
  assert.equal(late.map.nodes[1].text, '一');
});
