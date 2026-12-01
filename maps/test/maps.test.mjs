
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cluster, simplify, inView, metersPerPixel } from '../src/maps.mjs';

test('同格合并', () => {
  const r = cluster([{ x: 1, y: 1 }, { x: 2, y: 2 }], 10);
  assert.equal(r.length, 1);
  assert.equal(r[0].count, 2);
});
test('不同格分开', () => {
  const r = cluster([{ x: 1, y: 1 }, { x: 100, y: 100 }], 10);
  assert.equal(r.length, 2);
});
test('聚合点取平均', () => {
  const r = cluster([{ x: 0, y: 0 }, { x: 10, y: 10 }], 100);
  assert.equal(r[0].x, 5);
});
test('非法格大小返回空', () => {
  assert.deepEqual(cluster([{ x: 0, y: 0 }], 0), []);
});

test('近距点被丢', () => {
  const r = simplify([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 100, y: 0 }], 10);
  assert.equal(r.length, 2);
});
test('首点保留', () => {
  assert.equal(simplify([{ x: 5, y: 5 }], 100).length, 1);
});
test('空输入返回空', () => {
  assert.deepEqual(simplify([], 10), []);
});

test('内部点可见', () => {
  assert.equal(inView({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { x: 5, y: 5 }), true);
});
test('外部点不可见', () => {
  assert.equal(inView({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { x: 20, y: 5 }), false);
});
test('外扩后边缘可见', () => {
  assert.equal(inView({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { x: 12, y: 5 }, 5), true);
});

test('缩放越大每像素米数越少', () => {
  assert.ok(metersPerPixel(15, 0) < metersPerPixel(10, 0));
});
test('高纬度米数更少', () => {
  assert.ok(metersPerPixel(10, 60) < metersPerPixel(10, 0));
});
