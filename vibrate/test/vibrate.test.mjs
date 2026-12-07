
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pattern, total, fallback, throttle } from '../src/vibrate.mjs';

test('点击是单段', () => {
  assert.equal(pattern('tap').length, 1);
});
test('未知类型给默认', () => {
  assert.deepEqual(pattern('zzz'), [10]);
});
test('错误是三段', () => {
  assert.equal(pattern('error').filter((_, i) => i % 2 === 0).length, 3);
});
test('总时长只算震段', () => {
  assert.equal(total([20, 60, 20]), 40);
});
test('单段总时长', () => {
  assert.equal(total([200]), 200);
});
test('不支持时给空', () => {
  assert.deepEqual(fallback(false).pattern, []);
});
test('支持时不降级', () => {
  assert.equal(fallback(true), null);
});
test('超频被节流', () => {
  assert.equal(throttle([0, 10, 20, 30, 40, 50, 60]).length, 5);
});
test('不同窗口都保留', () => {
  assert.equal(throttle([0, 2000]).length, 2);
});
