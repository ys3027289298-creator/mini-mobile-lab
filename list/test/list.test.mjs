
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRange, restoreOffset, createReusePool } from '../src/list.mjs';

test('视口内范围', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 0, overscan: 0, total: 100 });
  assert.deepEqual(r, { start: 0, end: 4 });
});
test('滚动后范围跟随', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 500, overscan: 0, total: 100 });
  assert.deepEqual(r, { start: 10, end: 14 });
});
test('overscan 向外扩', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 500, overscan: 2, total: 100 });
  assert.deepEqual(r, { start: 8, end: 16 });
});
test('末尾不越界', () => {
  const r = visibleRange({ itemHeight: 50, viewportHeight: 200, scrollTop: 4900, overscan: 2, total: 100 });
  assert.equal(r.end, 100);
});
test('itemHeight 非法返回空', () => {
  assert.deepEqual(visibleRange({ itemHeight: 0, viewportHeight: 200, scrollTop: 0, total: 10 }), { start: 0, end: 0 });
});

test('恢复偏移夹在范围内', () => {
  assert.equal(restoreOffset(500, { itemHeight: 50, total: 5 }), 249);
});
test('负数归零', () => {
  assert.equal(restoreOffset(-10, { itemHeight: 50, total: 5 }), 0);
});
test('空列表归零', () => {
  assert.equal(restoreOffset(100, { itemHeight: 50, total: 0 }), 0);
});

test('池内复用同一实例', () => {
  const p = createReusePool();
  let n = 0;
  const a = p.get('k', () => ({ id: ++n }));
  const b = p.get('k', () => ({ id: ++n }));
  assert.equal(a, b);
  assert.equal(n, 1);
});
test('超容量淘汰最久未用', () => {
  const p = createReusePool({ capacity: 2 });
  p.get('a', () => 'a'); p.get('b', () => 'b');
  p.get('c', () => 'c');
  assert.deepEqual(p.keys(), ['b', 'c']);
});
test('访问会刷新顺序', () => {
  const p = createReusePool({ capacity: 2 });
  p.get('a', () => 'a'); p.get('b', () => 'b');
  p.get('a', () => 'a');
  p.get('c', () => 'c');
  assert.deepEqual(p.keys(), ['a', 'c']);
});
