
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allow, lock, during, keep } from '../src/rotate.mjs';

test('未锁定允许旋转', () => {
  assert.equal(allow({ orientation: 0 }, 90).ok, true);
});
test('锁定后拒绝', () => {
  assert.equal(allow({ lock: true, orientation: 0 }, 90).reason, 'locked');
});
test('锁定后方向不变', () => {
  assert.equal(allow({ lock: true, orientation: 0 }, 90).to, 0);
});
test('锁定记住原方向', () => {
  assert.equal(lock({ orientation: 90 }, true).before, 90);
});
test('解锁恢复原方向', () => {
  assert.equal(lock({ orientation: 0, before: 90 }, false).orientation, 90);
});
test('未锁时解锁不动', () => {
  assert.equal(lock({ orientation: 45 }, false).orientation, 45);
});
test('过渡期内忙', () => {
  assert.equal(during({ lastAt: 0 }, 100).busy, true);
});
test('过渡期过了不忙', () => {
  assert.equal(during({ lastAt: 0 }, 500).busy, false);
});
test('只保留指定字段', () => {
  assert.deepEqual(keep({ a: 1, b: 2 }, ['a']), { a: 1 });
});
test('缺字段不计', () => {
  assert.deepEqual(keep({}, ['a']), {});
});
