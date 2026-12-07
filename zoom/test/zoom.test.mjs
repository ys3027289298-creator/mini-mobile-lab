
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scale, anchor, clamp, reset } from '../src/zoom.mjs';

test('放大', () => {
  assert.equal(scale(1, 2), 2);
});
test('不超过上限', () => {
  assert.equal(scale(3, 2), 4);
});
test('不低于下限', () => {
  assert.equal(scale(1, 0.5), 1);
});
test('自定义上下限', () => {
  assert.equal(scale(1, 10, { max: 2 }), 2);
});
test('锚点为中心时偏移不变', () => {
  assert.equal(anchor(0, 2, 0), 0);
});
test('锚点偏离时偏移跟着变', () => {
  assert.equal(anchor(0, 2, 100), -100);
});
test('内容小于视口不偏移', () => {
  assert.equal(clamp(10, 50, 100), 0);
});
test('偏移超过右边界被夹', () => {
  assert.equal(clamp(-500, 300, 100), -200);
});
test('复位到原始', () => {
  assert.deepEqual(reset(), { scale: 1, x: 0, y: 0 });
});
