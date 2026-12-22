// 完了の印（done）は中心ノードに残らない。  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newMap, addChild, makeRoot, normalize, outline } from '../src/index.ts';

test('完了の枝を独立したマップにすると、中心ノードの完了は外れ、下のノードの完了は残る', () => {
  const map = newMap('中心');
  const a = addChild(map, map.nodes[0], 'a'), b = addChild(map, a, 'b');
  a.done = b.done = true;
  makeRoot(map, a);
  assert.equal(a.done, undefined);
  assert.equal(b.done, true);
  assert.match(outline(map, { withIds: true }), /b {2}\(n3 完了\)/);
});

test('中心ノードに付いた完了は、読み込むときに外す', () => {
  const map = newMap('中心');
  map.nodes[0].done = true;
  assert.equal(normalize(map).nodes[0].done, undefined);
});
